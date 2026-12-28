import { realpath } from "node:fs/promises";
import { rankedModels } from "./advisor.mjs";
import { makePlanRPC } from "./make-plan-rpc.mjs";

export const MAX_ROUNDS = 5;

export const ref = ({ providerID, modelID, variant }) => `${providerID}/${modelID}${variant === undefined ? "" : `#${variant}`}`;
const textModel = (model) => model.enabled && model.capabilities?.input?.includes("text");
const eligible = (model) => textModel(model) && model.capabilities.tools;
export const find = (models, { providerID, modelID, variant }, accepts = eligible) => {
  const model = models.find((candidate) => candidate.providerID === providerID && candidate.id === modelID && accepts(candidate));
  return model && (variant === undefined || model.variants.some(({ id }) => id === variant)) ? model : undefined;
};

/** The first line of the command text: the skill reads the settings from it (see "Settings" in skills/make-plan/SKILL.md). */
export const settingsLine = ({ writer, reviewer, helpers, rounds }) => `[make-plan settings] writer=${ref(writer)} reviewer=${ref(reviewer)} helpers=${ref(helpers)} rounds=${rounds}`;

export async function setupMakePlan(ctx) {
  const here = await realpath(ctx.location.directory);

  async function sourceOf(sessionID) {
    const source = await ctx.session.get({ sessionID });
    if (!source || (await realpath(source.location.directory)) !== here) throw new Error("Open the source session in its current directory and try again.");
    return source;
  }

  async function options({ sessionID, plan2 }) {
    const [source, { data: models }] = await Promise.all([sourceOf(sessionID), ctx.model.list()]);
    const current = source.model ?? (await ctx.model.default()).data;
    return { models: rankedModels(models, current, plan2 ? textModel : eligible) };
  }

  async function dispatch(sessionID, request, skill, settings, choices, accepts) {
    try {
      const [, { data: models }, listed] = await Promise.all([sourceOf(sessionID), ctx.model.list(), ctx.skill.list()]);
      if (!choices.every((choice) => find(models, choice, accepts))) return { ok: false, message: "That model or effort is no longer available. Choose again." };
      if (!(listed?.data ?? []).some((entry) => entry?.id === skill)) return { ok: false, message: `The ${skill} skill is not loaded in this session.` };
      const task = request.trim();
      const text = `/apana:${skill} ${settings}${task ? `\n${task}` : ""}`;
      await ctx.session.prompt({ sessionID, text, skills: [{ id: skill }] });
      return { ok: true, message: "Planning started in this session." };
    } catch {
      return { ok: false, message: "Planning could not start." };
    }
  }

  async function start({ sessionID, request, writer, reviewer, helpers, rounds }) {
    if (!Number.isInteger(rounds) || rounds < 0 || rounds > MAX_ROUNDS) return { ok: false, message: `Choose between 0 and ${MAX_ROUNDS} review rounds.` };
    return dispatch(sessionID, request, "make-plan", settingsLine({ writer, reviewer, helpers, rounds }),
      [writer, reviewer, helpers], eligible);
  }

  async function start2({ sessionID, request, executor, checker, reviewer }) {
    const settings = `--executor ${ref(executor)} --checker ${ref(checker)} --reviewer ${ref(reviewer)}`;
    return dispatch(sessionID, request, "make-plan2", settings, [executor, checker, reviewer], textModel);
  }

  const registration = await ctx.rpc.register(makePlanRPC, { options, start, start2 });
  return { dispose: () => registration.dispose() };
}
