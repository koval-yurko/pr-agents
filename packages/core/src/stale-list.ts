import { parse } from "yaml";
import { THIN_WORKFLOW_NAME } from "./types.ts";

/** CI workflows that ran on the head commit but do not start our thin workflow. */
export function unwatchedWorkflows(input: { onHead: string[]; thinWorkflowYaml: string }): string[] {
  const listed: string[] = parse(input.thinWorkflowYaml)?.on?.workflow_run?.workflows ?? [];
  return [...new Set(input.onHead)].filter((name) => name !== THIN_WORKFLOW_NAME && !listed.includes(name));
}
