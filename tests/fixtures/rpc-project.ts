import { makeCrankProject } from "../helpers.ts";

const proto = (pkg: string) =>
  [
    'syntax = "proto3";',
    `package ${pkg};`,
    "",
    "service SpellService {",
    "  rpc ListSpells(ListSpellsRequest) returns (ListSpellsResponse) {}",
    "}",
    "",
  ].join("\n");

const connect = (dir: string, pkg: string) =>
  [
    `package ${dir}`,
    "",
    "const (",
    `\tSpellServiceListSpellsProcedure = "/${pkg}.SpellService/ListSpells"`,
    ")",
    "",
  ].join("\n");

/** A Go file whose `receiver` method serves ListSpells, importing the connect package at `dir`. */
const provider = (receiver: string, dir: string, pkg: string) =>
  [
    "package main",
    "",
    `import ${pkg} "example.com/fx/api/gen/${dir}"`,
    "",
    `var _ = ${pkg}.SpellServiceListSpellsProcedure`,
    "",
    `func (s *${receiver}) ListSpells() error {`,
    "\treturn nil",
    "}",
    "",
  ].join("\n");

const generated = (service: string) =>
  [
    "/**",
    ` * @generated from service ${service}`,
    " */",
    "export const SpellService = serviceDesc();",
    "",
  ].join("\n");

/** The TS line that reaches a service through its generated name `local`. */
export const consumerLine = (local: string) => `  return useQuery(${local}.method.listSpells);`;

/**
 * A project shaped like brew-pg in small: two `SpellService` protos with one `ListSpells` each,
 * their Go connect packages and providers, a test file with a second dnd provider, their generated
 * TS clients and a web app reaching both through a pnpm workspace package. `extra` adds or replaces files.
 */
export function rpcProject(extra: Record<string, string> = {}): string {
  return makeCrankProject({
    "pnpm-workspace.yaml": 'packages:\n  - "common"\n  - "web"\n',
    "common/package.json": JSON.stringify({
      name: "@fx/common",
      exports: { "./gen/*": "./src/gen/*.ts" },
    }),
    "web/package.json": JSON.stringify({ name: "web" }),
    "api/proto/fx/dnd/v1/spell.proto": proto("fx.dnd.v1"),
    "api/proto/fx/nimble/v1/spell.proto": proto("fx.nimble.v1"),
    "api/go.mod": "module example.com/fx/api\n\ngo 1.22\n",
    "api/gen/fx/dnd/v1/dndv1connect/spell.connect.go": connect("dndv1connect", "fx.dnd.v1"),
    "api/gen/fx/nimble/v1/nimblev1connect/spell.connect.go": connect(
      "nimblev1connect",
      "fx.nimble.v1",
    ),
    // A method beside the constant it imports is the generated package's own stub, never the provider.
    "api/gen/fx/dnd/v1/dndv1connect/handler.go": provider(
      "UnimplementedSpellServiceHandler",
      "fx/dnd/v1/dndv1connect",
      "dndv1connect",
    ),
    "api/dnd_spell.go": provider("dndSpellServer", "fx/dnd/v1/dndv1connect", "dndv1connect"),
    "api/nimble_spell.go": provider(
      "nimbleSpellServer",
      "fx/nimble/v1/nimblev1connect",
      "nimblev1connect",
    ),
    "api/auth_test.go": provider("authServer", "fx/dnd/v1/dndv1connect", "dndv1connect"),
    "common/src/gen/fx/dnd/v1/spell_pb.ts": generated("fx.dnd.v1.SpellService"),
    "common/src/gen/fx/nimble/v1/spell_pb.ts": generated("fx.nimble.v1.SpellService"),
    "web/src/queries.ts": [
      'import { SpellService as DndSpellService } from "@fx/common/gen/fx/dnd/v1/spell_pb";',
      'import { SpellService as NimbleSpellService } from "@fx/common/gen/fx/nimble/v1/spell_pb";',
      "",
      "export function dndSpells() {",
      consumerLine("DndSpellService"),
      "}",
      "",
      "export function nimbleSpells() {",
      consumerLine("NimbleSpellService"),
      "}",
      "",
    ].join("\n"),
    "web/src/wire.ts": [
      'import { SpellService } from "@fx/common/gen/fx/dnd/v1/spell_pb";',
      "",
      "export const wire = makeWire(SpellService);",
      "export function viaWire() {",
      "  return wire.listSpells();",
      "}",
      "",
    ].join("\n"),
    ...extra,
  });
}
