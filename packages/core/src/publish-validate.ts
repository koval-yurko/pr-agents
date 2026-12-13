import type { Action, AgentResult } from "./artifacts.ts";
import { encodeState, stripMarkers } from "./state.ts";
import { AGENTS, type AgentName } from "./types.ts";

type Conclusion = Extract<Action, { type: "check_run" }>["conclusion"];
export interface CheckWrite { type: "check_run"; name: string; title: string; summary: string; text: string; conclusion: Conclusion }
export type Write = { type: "comment"; body: string } | CheckWrite;

export class InvalidResult extends Error {}

const MAX_TEXT = 60_000;
/** GitHub rejects a comment body or a check text above 65,535 characters. */
const MAX_WITH_STATE = 65_000;

/** The result comes from the untrusted job. Throws when any part of it is not allowed, so nothing is written. */
export function planWrites(agent: AgentName, result: AgentResult): Write[] {
  const { checkName } = AGENTS[agent];
  const clean = (text: string, required: boolean) => {
    if (text.length > MAX_TEXT) throw new InvalidResult(`a text has ${text.length} characters; the limit is ${MAX_TEXT}`);
    const stripped = stripMarkers(text).trim();
    if (required && !stripped) throw new InvalidResult("a text is empty");
    return stripped;
  };

  const writes = result.actions.map((action): Write => {
    if (action.type === "comment") return { type: "comment", body: clean(action.body, true) };
    if (!checkName) throw new InvalidResult(`${agent} must not write a check run`);
    if (agent === "reviewer" && action.conclusion !== "neutral") throw new InvalidResult("a Reviewer check must be neutral");
    return {
      type: "check_run",
      name: checkName,
      title: clean(action.title, true),
      summary: clean(action.summary, true),
      text: clean(action.text ?? "", false),
      conclusion: action.conclusion,
    };
  });

  if (result.state !== undefined) addState(writes, checkName ? "check_run" : "comment", result.state);
  return writes;
}

function addState(writes: Write[], type: Write["type"], state: unknown): void {
  const target = writes.find((w) => w.type === type);
  if (!target) throw new InvalidResult(`a state needs a ${type}`);
  let marker: string;
  try {
    marker = encodeState(state);
  } catch (e) {
    throw new InvalidResult((e as Error).message);
  }
  const join = (text: string) => {
    const all = `${text}\n\n${marker}`.trimStart();
    if (all.length > MAX_WITH_STATE) throw new InvalidResult("the text and the state are too long together");
    return all;
  };
  if (target.type === "comment") target.body = join(target.body);
  else target.text = join(target.text);
}
