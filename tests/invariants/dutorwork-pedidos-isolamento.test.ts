import { execFileSync } from "node:child_process";
import { beforeAll, describe, expect, it } from "vitest";

const container = process.env.TEST_DB_CONTAINER;
if (!container) throw new Error("TEST_DB_CONTAINER not set — rode via pnpm test:db");
const containerName: string = container;
function sql(script: string): string {
  return execFileSync("docker", ["exec", "-i", containerName, "psql", "-U", "postgres",
    "-d", "postgres", "-v", "ON_ERROR_STOP=1", "-tA", "-f", "-"],
    { input: script, encoding: "utf8" }).trim();
}
const A = "93489348-0000-4000-8000-00000000000a";
const B = "93489348-0000-4000-8000-00000000000b";
const UA = "93489348-1111-4000-8000-00000000000a";
const UB = "93489348-1111-4000-8000-00000000000b";
function countAs(user: string, query: string): number {
  const output = sql(`set role authenticated;
    select set_config('request.jwt.claims', '{"sub":"${user}"}', false);
    ${query}`);
  const last = output.split("\n").at(-1) ?? "";
  if (!/^\d+$/.test(last)) throw new Error(`unexpected psql output: ${output}`);
  return Number(last);
}
beforeAll(() => {
  sql(`
    insert into auth.users (id, email) values
      ('${UA}', 'pedido-9348-a@invariant.test'), ('${UB}', 'pedido-9348-b@invariant.test')
      on conflict (id) do nothing;
    insert into public.organizations (id, slug, legal_name, display_name) values
      ('${A}', 'pedido-9348-a', 'Pedido 9348 A', 'Pedido A'),
      ('${B}', 'pedido-9348-b', 'Pedido 9348 B', 'Pedido B')
      on conflict (id) do nothing;
    insert into public.user_organizations (user_id, organization_id, role, accepted_at) values
      ('${UA}', '${A}', 'agent', now()), ('${UB}', '${B}', 'agent', now())
      on conflict do nothing;
    insert into public.dutorwork_pedidos (organization_id, nunota, cliente_nome) values
      ('${A}', 9348001, 'Cliente sintético A'), ('${B}', 9348002, 'Cliente sintético B')
      on conflict (organization_id, nunota) do nothing;
  `);
});
describe("dutorwork_pedidos — isolamento entre organizações", () => {
  it.each([["A", UA, A, B], ["B", UB, B, A]])(
    "JWT de %s lê a própria linha e nenhuma do vizinho",
    (_side, user, own, other) => {
      const local = countAs(user, `select count(*) from public.dutorwork_pedidos where organization_id = '${own}';`);
      expect(local).toBeGreaterThan(0);
      expect(countAs(user, `select count(*) from public.dutorwork_pedidos where organization_id = '${other}';`)).toBe(0);
      expect(countAs(user, "select count(*) from public.dutorwork_pedidos;")).toBe(local);
    },
  );
});
