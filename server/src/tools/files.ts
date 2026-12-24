import { z } from "zod";
import type { DescribeList } from "../apiTypes.js";
import { BridgeError, isGroupFile } from "../errors.js";
import { lookupFaultTexts } from "../faultText.js";
import { findJobs } from "../findJobs.js";
import { formatDescribeFileJob, formatDescribeFileList, formatDescribeJob, formatDescribeList, formatEcus, formatFileTable } from "../formatEdiabas.js";
import type { PolicyGuard } from "../policy.js";
import { gateRefusal } from "../preflight.js";
import type { TelegramRule } from "../telegramRule.js";
import { tool, type Tool } from "../toolDef.js";
import { Name } from "./deps.js";

/** The tools that read SGBD files through the engine: nothing goes to the car. */
export interface FileToolDeps {
  policy: PolicyGuard;
  /** The config file the engine is started with, named where a job needs the owner's approval. */
  engineConfigPath: string | undefined;
  /** The telegram rule the pre-flight judges a job with, loaded when first asked for. */
  telegramRule: () => TelegramRule;
}

const Filter = z.string().min(1).max(64);
/** Further describe requests after one cut off by the engine's time limit. */
const DESCRIBE_FOLLOW_UPS = 2;

const commentCount = (d: DescribeList): number => d.jobs.filter((j) => j.comment).length;

export function fileTools(d: FileToolDeps): Tool[] {
  const { policy } = d;
  const wouldRefuse = (code: string | null | undefined) => gateRefusal(d.telegramRule(), code);
  return [
    tool({
      name: "ediabas_list_ecus",
      reach: "engine",
      title: "List EDIABAS ECU files",
      description:
        "List the SGBD (.prg) and group (.grp) names in the EDIABAS Ecu folder, optionally filtered by a " +
        "case-insensitive name substring. Use it to find the exact ECU name before describing or reading it; never guess " +
        "names. Reads files only; does not talk to the car.",
      input: { filter: Filter.optional().describe("Case-insensitive substring of the name.") },
      narrow: "Use filter.",
      check: () => void policy.require(),
      run: async (a, { files }) => formatEcus(await files.listEcus(a.filter), a.filter),
    }),
    tool({
      name: "ediabas_describe",
      reach: "engine",
      title: "Describe an SGBD's jobs",
      description:
        "Reads the SGBD's .prg file by default (the engine on this Mac reads it: no EDIABAS, no cable, no car and nothing sent; works at the desk). " +
        "Without `job`: list an ECU's (SGBD's) jobs with their descriptions, what each job's code sends, and whether each is runnable through the " +
        "bridge (optionally filtered by name substring). With `job`: that job's description, arguments, results and what it sends. " +
        "`filter` is ignored when `job` is given. It also lists the file's tables, and `table` reads one, `filter` matching any cell: " +
        "fault-location texts (FORTTEXTE), environment conditions with units (FUMWELTMATRIX, FUMWELTTEXTE). " +
        "`fromFile: false` asks the engine's own describe: nothing is sent either way; it is how a group file (.grp) is described, " +
        "through the variant the car last resolved it to. " +
        "`namesOnly` (only with `fromFile: false`) lists names without reading descriptions: faster, but nothing is screened, so verdicts go by name only. " +
        "Use it to find job names and arguments; never guess them. Read-only.",
      input: {
        ecu: Name.describe("SGBD or group name, e.g. from ediabas_list_ecus."),
        job: Name.optional().describe("One job to describe."),
        filter: Filter.optional().describe("Case-insensitive substring of job names (job list only)."),
        namesOnly: z
          .boolean()
          .optional()
          .describe("Only with fromFile: false; job list only: names without descriptions (faster; not screened). Ignored otherwise."),
        fromFile: z
          .boolean()
          .optional()
          .describe(
            "Default true: read the SGBD file, with what each job sends and the file's tables. false asks the engine's own describe: nothing is sent either way; it is how a group file (.grp) is described, through the variant the car last resolved it to.",
          ),
        table: Name.optional().describe("One table of the file (needs fromFile, the default; rows filtered by `filter`, any cell)."),
      },
      narrow: "Use filter, or job to describe one job.",
      audit: (a) => ({ ecu: a.ecu, job: a.table !== undefined ? `(table ${a.table})` : (a.job ?? "(job list)") }),
      check: (a) => {
        policy.checkShape(a.ecu, a.job);
        if (a.table !== undefined && (a.fromFile === false || a.job !== undefined)) {
          throw new BridgeError("invalid_arguments", `\`table\` reads the SGBD file: it needs fromFile (the default) and no \`job\`. Nothing was sent.`);
        }
      },
      run: async (a, { files }) => {
        const mac = (job: string) => policy.evaluate({ ecu: a.ecu, job });
        /** Through the engine's own describe. */
        const describeByBackend = async (): Promise<string> => {
          if (a.job !== undefined) return formatDescribeJob(await files.describeJob({ ecu: a.ecu, job: a.job }), mac(a.job), d.engineConfigPath);
          const namesOnly = a.namesOnly === true;
          const ask = () => files.describeJobs({ ecu: a.ecu, filter: a.filter, comments: namesOnly ? false : undefined });
          let list = await ask();
          // Cut off by time: the engine keeps every description it read, so asking again goes on
          // from there. Only while each answer reads more than the one before.
          for (let i = 0; i < DESCRIBE_FOLLOW_UPS && !namesOnly && list.commentsCutOff === "time_limit"; i++) {
            const next = await ask();
            const gained = commentCount(next) > commentCount(list);
            list = next;
            if (!gained) break;
          }
          const text = formatDescribeList(list, a.filter, mac);
          if (!namesOnly) return text;
          const [head, ...rest] = text.split("\n");
          return [head, "(names only: not screened, verdicts by name)", ...rest].join("\n");
        };
        if (a.fromFile === false) return describeByBackend();
        if (a.table !== undefined) return formatFileTable(await files.describeFileTable({ ecu: a.ecu, table: a.table, filter: a.filter }), a.filter);
        try {
          if (a.job !== undefined) return formatDescribeFileJob(await files.describeFileJob({ ecu: a.ecu, job: a.job }), mac(a.job), d.engineConfigPath, wouldRefuse);
          const text = formatDescribeFileList(await files.describeFileJobs({ ecu: a.ecu, filter: a.filter, code: true }), a.filter, mac, wouldRefuse);
          if (a.namesOnly !== true) return text;
          const [head, ...rest] = text.split("\n");
          return [head, "(namesOnly applies only with fromFile: false)", ...rest].join("\n");
        } catch (e) {
          // A group file has no file of its own to read: the engine's describe answers
          // it through the variant the car last resolved it to (needs_car when there is none yet).
          if (!isGroupFile(e)) throw e;
          const [head, ...rest] = (await describeByBackend()).split("\n");
          return [head, "(a group file: described through the variant the car last resolved it to; no sends lines)", ...rest].join("\n");
        }
      },
    }),
    tool({
      name: "ediabas_fault_text",
      reach: "engine",
      title: "Fault and info texts from the SGBD files",
      description:
        "Looks up the texts of fault codes (FORTTEXTE) in the SGBD files, for several modules in one call. " +
        "The engine reads the .prg files on this Mac: no cable, no car and nothing sent. " +
        "Codes are hex, as the fault tables print them (944E or 0x944E, any case). `info: true` looks up info memory codes (IORTTEXTE) instead. " +
        "A code with no row in the asked table is tried in the other table of the same file and in sibling SGBDs (KGM_60 then KGM_*), labelled with where the text came from; with none it says so. A group file or unknown name tries up to 3 .prg files whose name contains it, labelled as candidates. Read-only.",
      input: {
        lookups: z
          .array(
            z.object({
              ecu: Name.describe("SGBD name, e.g. from ediabas_list_ecus."),
              codes: z.array(z.string().max(12)).min(1).max(50).describe("Fault codes in hex, e.g. 944E or 0x944E."),
              info: z.boolean().optional().describe("Look up info memory codes (IORTTEXTE) instead of fault codes."),
            }),
          )
          .min(1)
          .max(20),
      },
      narrow: "Ask for fewer ECUs or fewer codes.",
      audit: (a) => ({ ecu: a.lookups.map((l) => l.ecu).join(","), job: "(fault text)" }),
      check: (a) => {
        for (const l of a.lookups) policy.checkShape(l.ecu);
      },
      run: (a, { files }) => lookupFaultTexts({ client: files, policy }, a.lookups),
    }),
    tool({
      name: "ediabas_find_jobs",
      reach: "engine",
      title: "Find jobs by keyword in SGBD files",
      description:
        "Searches the job names, descriptions, arguments and results of several SGBD files for keywords, ranked by how many of your terms a job matches. " +
        "The engine reads the .prg files on this Mac: no cable, no car and nothing sent. " +
        "Terms are matched as case-insensitive substrings in the SGBD's own words, mostly German (e.g. SCHLUESSEL, FBD, FUNK, ANTENNE, OEL, NIVEAU, DEJUST, PUMPE): give several. " +
        "Each job shows whether the policy allows it and whether the telegram check would refuse what it sends; `allowedOnly` hides refused jobs. Read-only.",
      input: {
        ecus: z.array(Name).min(1).max(10).describe("SGBD names, e.g. from ediabas_list_ecus."),
        terms: z.array(z.string().min(2).max(40)).min(1).max(8).describe("Keywords, ideally German, e.g. SCHLUESSEL, FBD."),
        allowedOnly: z.boolean().optional().describe("Hide jobs the policy or the telegram check refuses (jobs needing review stay, marked)."),
      },
      narrow: "Ask for fewer ECUs or add a term.",
      audit: (a) => ({ ecu: a.ecus.join(","), job: "(find jobs)" }),
      check: (a) => {
        for (const e of a.ecus) policy.checkShape(e);
      },
      run: (a, { files }) => findJobs({ client: files, policy, wouldRefuse }, a.ecus, a.terms, a.allowedOnly ?? false),
    }),
  ];
}
