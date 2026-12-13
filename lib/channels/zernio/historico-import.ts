import type { SupabaseClient } from "@supabase/supabase-js";
import { canonicalPhoneBR } from "@/lib/channels/phone-variants";
import { encontrarContatoPorTelefoneComAnonimizacao } from "@/lib/channels/contato-por-telefone";
import { perguntarTitularesApagadosNoLote } from "@/lib/channels/meta/titular-apagado";
import { resolveZernioCreds } from "./credentials";

type Conversation = {
  id: string; accountId: string; platform: string; participantId: string;
  participantName?: string | null; contentNotRetained?: boolean;
};
type Message = {
  id: string; accountId: string; platform: string; conversationId: string;
  direction: "incoming" | "outgoing"; message?: string | null; createdAt: string;
  attachments?: Array<{ type?: string; mimeType?: string | null }>;
};
export interface HistoryCursor {
  listCursor?: string;
  index: number;
  messageCursor?: string;
}
type Page<T> = {
  data?: T[]; messages?: T[];
  pagination?: { hasMore?: boolean; nextCursor?: string | null };
  meta?: { accountsFailed?: number };
};

/** A página é pequena: a tela retoma com o cursor e a chave nunca sai do servidor. */
async function page<T>(url: URL, key: string): Promise<Page<T>> {
  const response = await fetch(url, {
    headers: { Authorization: `Bearer ${key}` },
    cache: "no-store",
    signal: AbortSignal.timeout(15000),
  });
  if (!response.ok) throw new Error(`zernio_history_http_${response.status}`);
  return await response.json() as Page<T>;
}

function phoneOf(c: Conversation): string | null {
  // Grupos e identificadores opacos não viram clientes telefônicos.
  const digits = c.participantId.replace(/\D/g, "");
  return /^\d{10,15}$/.test(digits) && !c.participantId.includes("@")
    ? canonicalPhoneBR(`+${digits}`)
    : null;
}

function typeOf(m: Message): string {
  const kind = m.attachments?.[0]?.type;
  if (kind === "image" || kind === "video" || kind === "audio" || kind === "sticker") return kind;
  return kind ? "document" : "text";
}

export async function importZernioHistoryPage(
  admin: SupabaseClient,
  input: { organizationId: string; sessionId: string; accountId: string; cursor: HistoryCursor; days: number },
): Promise<{ cursor: HistoryCursor | null; imported: number; existing: number; skipped: number }> {
  const creds = await resolveZernioCreds(admin, {
    organizationId: input.organizationId, accountId: input.accountId,
  });
  if (!creds || creds.accountId !== input.accountId) throw new Error("zernio_history_credentials_unavailable");
  const base = new URL(`${creds.baseUrl}/v1/inbox/conversations`);
  base.searchParams.set("accountId", input.accountId);
  base.searchParams.set("platform", "whatsapp");
  base.searchParams.set("limit", "100");
  if (input.cursor.listCursor) base.searchParams.set("cursor", input.cursor.listCursor);
  const list = await page<Conversation>(base, creds.apiKey);
  if ((list.meta?.accountsFailed ?? 0) > 0) throw new Error("zernio_history_account_unavailable");
  if (list.pagination?.hasMore && !list.pagination.nextCursor) throw new Error("zernio_history_cursor_missing");
  const conversations = list.data ?? [];
  if (input.cursor.index >= conversations.length) {
    if (list.pagination?.hasMore && list.pagination.nextCursor) {
      return { cursor: { listCursor: list.pagination.nextCursor, index: 0 }, imported: 0, existing: 0, skipped: 0 };
    }
    return { cursor: null, imported: 0, existing: 0, skipped: 0 };
  }

  const c = conversations[input.cursor.index]!;
  const advance = (): HistoryCursor | null => {
    if (input.cursor.index + 1 < conversations.length)
      return { listCursor: input.cursor.listCursor, index: input.cursor.index + 1 };
    if (list.pagination?.hasMore && list.pagination.nextCursor)
      return { listCursor: list.pagination.nextCursor, index: 0 };
    return null;
  };
  const phone = c.accountId === input.accountId && c.platform === "whatsapp" ? phoneOf(c) : null;
  if (!phone || c.contentNotRetained) return { cursor: advance(), imported: 0, existing: 0, skipped: 1 };

  // Falha na consulta de apagamento impede importar: privacidade vence completude.
  const deleted = await perguntarTitularesApagadosNoLote(admin, input.organizationId, [phone]);
  if (deleted.erro) throw new Error("zernio_history_privacy_lookup_failed");
  if (deleted.apagados.has(phone)) return { cursor: advance(), imported: 0, existing: 0, skipped: 1 };
  const existingContact = await encontrarContatoPorTelefoneComAnonimizacao(admin, input.organizationId, phone);
  if (existingContact?.is_anonymized) return { cursor: advance(), imported: 0, existing: 0, skipped: 1 };

  const url = new URL(`${creds.baseUrl}/v1/inbox/conversations/${encodeURIComponent(c.id)}/messages`);
  url.searchParams.set("accountId", input.accountId);
  url.searchParams.set("sortOrder", "asc");
  url.searchParams.set("limit", "100");
  if (input.cursor.messageCursor) url.searchParams.set("cursor", input.cursor.messageCursor);
  const result = await page<Message>(url, creds.apiKey);
  if (result.pagination?.hasMore && !result.pagination.nextCursor) throw new Error("zernio_history_cursor_missing");
  const messages = result.messages ?? [];
  const cutoff = Date.now() - input.days * 86400000;
  const valid = messages.filter(m =>
    m.accountId === input.accountId && m.platform === "whatsapp" && m.conversationId === c.id &&
    !!m.id && Number.isFinite(Date.parse(m.createdAt)) && Date.parse(m.createdAt) >= cutoff
  );
  if (valid.length === 0 && !result.pagination?.hasMore)
    return { cursor: advance(), imported: 0, existing: 0, skipped: 0 };

  const { data: contactId, error: contactError } = await admin.rpc("fn_upsert_wa_contact" as never, {
    p_org: input.organizationId, p_kind: "phone",
    p_phone: existingContact?.phone_number ? canonicalPhoneBR(existingContact.phone_number) : phone,
    p_lid: null, p_chat_id: c.id, p_notify: c.participantName ?? null,
  } as never);
  if (contactError || !contactId) throw new Error("zernio_history_contact_failed");
  const lastAt = valid.reduce<string | null>((max, m) => !max || m.createdAt > max ? m.createdAt : max, null);
  const { data: conversationId, error: conversationError } = await admin.rpc(
    "fn_upsert_wa_conversation_importada" as never, {
      p_org: input.organizationId, p_contact: contactId as string,
      p_session: input.sessionId, p_last_message_at: lastAt,
    } as never
  );
  if (conversationError || !conversationId) throw new Error("zernio_history_conversation_failed");
  const { error: threadError } = await admin.from("conversations")
    .update({ provider_conversation_id: c.id }).eq("organization_id", input.organizationId)
    .eq("id", conversationId as string);
  if (threadError) throw new Error("zernio_history_thread_failed");

  let imported = 0, existing = 0;
  for (const m of valid) {
    const kind = typeOf(m);
    const { error } = await admin.from("messages").insert({
      organization_id: input.organizationId, channel_session_id: input.sessionId,
      conversation_id: conversationId as string, contact_id: contactId as string,
      external_id: m.id, direction: m.direction === "outgoing" ? "outbound" : "inbound",
      sent_via: "external_device", status: m.direction === "outgoing" ? "sent" : "delivered",
      type: kind, body: m.message ?? (kind === "text" ? null : `[${kind}]`),
      sent_at: m.createdAt,
      metadata: { historico_importado: "true", origem_historico: "zernio",
        ...(kind !== "text" ? { media_status: "indisponivel" } : {}) },
    });
    if (!error) imported++;
    else if (error.code === "23505") existing++;
    else throw new Error(`zernio_history_insert_failed: ${error.code ?? "unknown"}`);
  }
  const cursor = result.pagination?.hasMore && result.pagination.nextCursor
    ? { ...input.cursor, messageCursor: result.pagination.nextCursor }
    : advance();
  return { cursor, imported, existing, skipped: messages.length - valid.length };
}
