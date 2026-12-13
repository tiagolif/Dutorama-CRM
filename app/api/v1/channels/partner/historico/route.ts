import { randomUUID } from "node:crypto";
import type { NextRequest } from "next/server";
import { z } from "zod";

import { fail, ok } from "@/lib/api/wrappers";
import { requireRole } from "@/lib/auth/require-role";
import { requireSupportWrite } from "@/lib/impersonate/support";
import { findPartnerSession } from "@/lib/channels/connect";
import { importZernioHistoryPage } from "@/lib/channels/zernio/historico-import";
import { createAdminClient } from "@/lib/supabase/admin";
import { audit } from "@/lib/audit";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const requestSchema = z.object({
  days: z.union([z.literal(30), z.literal(90), z.literal(180)]).default(180),
  cursor: z.object({
    listCursor: z.string().max(4096).optional(),
    index: z.number().int().min(0).max(99),
    messageCursor: z.string().max(4096).optional(),
  }).nullable().optional(),
});

/** Importa uma única página por chamada, sem prender a conexão por horas. */
export async function POST(req: NextRequest): Promise<Response> {
  const denied = await requireSupportWrite();
  if (denied) return denied;
  const requestId = randomUUID();
  const auth = await requireRole("admin", { requestId, resource: "channels_partner" });
  if (!auth.ok) return auth.response;
  const parsed = requestSchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return fail("validation_failed", "Pedido de histórico inválido.", 422, { requestId });

  const admin = createAdminClient();
  const session = await findPartnerSession(admin, auth.org.orgId);
  if (!session || session.archivedAt || !session.accountId)
    return fail("state_conflict", "Conecte o número parceiro antes de importar.", 409, { requestId });
  try {
    const result = await importZernioHistoryPage(admin, {
      organizationId: auth.org.orgId, sessionId: session.id, accountId: session.accountId,
      cursor: parsed.data.cursor ?? { index: 0 }, days: parsed.data.days,
    });
    // Contagens apenas: nenhum conteúdo pessoal vai para o audit log.
    void audit({
      action: "channel.historico_import_started",
      actorUserId: auth.user.id, organizationId: auth.org.orgId,
      resourceType: "channel_session", resourceId: session.id, requestId,
      metadata: { origem: "zernio", gravadas: result.imported, existentes: result.existing },
    });
    return ok(result, { requestId });
  } catch (error) {
    return fail("channel_unavailable",
      error instanceof Error ? error.message : "Não foi possível importar o histórico.",
      502, { requestId });
  }
}
