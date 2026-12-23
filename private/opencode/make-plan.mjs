import { realpath } from "node:fs/promises";
import { rankedModels } from "./advisor.mjs";
import { makePlanRPC } from "./make-plan-rpc.mjs";

const SKILL = "make-plan";
export const MAX_ROUNDS = 5;

export const ref = ({ providerID, modelID, variant }) => `${providerID}/${modelID}${variant === undefined ? "" : `#${variant}`}`;
const eligible = (model) => model.enabled && model.capabilities?.tools && model.capabilities?.input?.includes("text");
export const find = (models, { providerID, modelID, variant }) => {
  const model = models.find((candidate) => candidate.providerID === providerID && candidate.id === modelID && eligible(candidate));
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

  async function options({ sessionID }) {
    const [source, { data: models }] = await Promise.all([sourceOf(sessionID), ctx.model.list()]);
    const current = source.model ?? (await ctx.model.default()).data;
    return { models: rankedModels(models, current) };
  }

  async function start({ sessionID, request, writer, reviewer, helpers, rounds }) {
    try {
      if (!Number.isInteger(rounds) || rounds < 0 || rounds > MAX_ROUNDS) return { ok: false, message: `Choose between 0 and ${MAX_ROUNDS} review rounds.` };
      const [, { data: models }, listed] = await Promise.all([sourceOf(sessionID), ctx.model.list(), ctx.skill.list()]);
      if (![writer, reviewer, helpers].every((choice) => find(models, choice))) return { ok: false, message: "That model or effort is no longer available. Choose again." };
      if (!(listed?.data ?? []).some((skill) => skill?.id === SKILL)) return { ok: false, message: "The make-plan skill is not loaded in this session." };
      const text = `/apana:${SKILL} ${settingsLine({ writer, reviewer, helpers, rounds })}${request.trim() ? `\n${request.trim()}` : ""}`;
      await ctx.session.prompt({ sessionID, text, skills: [{ id: SKILL }] });
      return { ok: true, message: "Planning started in this session." };
    } catch {
      return { ok: false, message: "Planning could not start." };
    }
  }

  const registration = await ctx.rpc.register(makePlanRPC, { options, start });
  return { dispose: () => registration.dispose() };
}
