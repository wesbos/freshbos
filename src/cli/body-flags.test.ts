import { describe, expect, it } from "vite-plus/test";
import { COMMAND_REGISTRY } from "./commands";
import { runCli } from "./index";
import type { ArgSpec, CommandDef, CommandGroup, OptionSpec } from "./types";
import { ExitCode } from "./types";

function leaves(group: CommandGroup, prefix: string[] = []): Array<[string[], CommandDef]> {
  const at = [...prefix, group.name];
  return [
    ...group.commands.map((c): [string[], CommandDef] => [[...at, c.name], c]),
    ...(group.subgroups ?? []).flatMap((sub) => leaves(sub, at)),
  ];
}

const argValue = (arg: ArgSpec) =>
  arg.name === "method" ? "POST" : arg.name === "path" ? "/api/x" : "1";
const optionValue = (spec: OptionSpec) =>
  spec.choices?.[0] ?? (spec.description.includes("YYYY-MM-DD") ? "2026-01-31" : "1");

describe("CLI request body flags", () => {
  it("sends --set or refuses it on every command, and never drops it", async () => {
    const dropped: string[] = [];
    for (const [path, def] of COMMAND_REGISTRY.flatMap((group) => leaves(group))) {
      let stdout = "";
      let stderr = "";
      const code = await runCli(
        [
          ...path,
          ...(def.args ?? []).filter((a) => a.required).map(argValue),
          ...(def.options ?? [])
            .filter((o) => o.required)
            .map((o) => `--${o.name}=${optionValue(o)}`),
          "--set",
          "zzProbe=1",
          "--dry-run",
          "--url",
          "https://books.example.com",
          "--token",
          "t",
        ],
        {
          configPath: "/nonexistent/bosbooks.json",
          env: {},
          fetchImpl: async () => Response.json({ data: [] }),
          io: {
            stdout: (chunk) => void (stdout += Buffer.from(chunk as string).toString()),
            stderr: (chunk) => void (stderr += chunk),
            stdinText: async () => "x",
            isStdoutTty: false,
          },
        },
      );
      if (code === ExitCode.OK && !stdout.includes("zzProbe")) dropped.push(path.join(" "));
      const readsOrDeletes = def.endpoints?.every((e) => ["GET", "DELETE"].includes(e.method));
      if (def.takesBody === false || (readsOrDeletes && !def.takesBody))
        expect(stderr).toContain("does not take --set");
    }
    expect(dropped).toEqual([]);
  });

  it("refuses --data on the built-in commands", async () => {
    for (const argv of [["doctor"], ["commands"], ["completion", "bash"]]) {
      let stderr = "";
      const io = {
        stdout: () => undefined,
        stderr: (chunk: string) => void (stderr += chunk),
        stdinText: async () => "",
        isStdoutTty: false,
      };
      const configPath = "/nonexistent/bosbooks.json";
      const code = await runCli([...argv, "--data", "{}"], { configPath, env: {}, io });
      expect(code).toBe(ExitCode.USAGE);
      expect(stderr).toContain("does not take --set");
    }
  });
});
