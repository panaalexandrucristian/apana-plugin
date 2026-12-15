import { realpath } from "node:fs/promises";
import { rankedModels } from "./advisor.mjs";
import { find, ref } from "./make-plan.mjs";
import { reviewDiffRPC } from "./review-diff-rpc.mjs";

const SKILL = "review-diff";

/** The first line of the command text: the skill reads the reviewer from it (see "Settings" in skills/review-diff/SKILL.md). */
export const settingsLine = ({ reviewer }) => `[review-diff settings] reviewer=${ref(reviewer)}`;

export async function setupReviewDiff(ctx) {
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

  async function start({ sessionID, request, reviewer }) {
    try {
      const [, { data: models }, listed] = await Promise.all([sourceOf(sessionID), ctx.model.list(), ctx.skill.list()]);
      if (!find(models, reviewer)) return { ok: false, message: "That model or effort is no longer available. Choose again." };
      if (!(listed?.data ?? []).some((skill) => skill?.id === SKILL)) return { ok: false, message: "The review-diff skill is not loaded in this session." };
      const text = `/apana:${SKILL} ${settingsLine({ reviewer })}${request.trim() ? `\n${request.trim()}` : ""}`;
      await ctx.session.prompt({ sessionID, text, skills: [{ id: SKILL }] });
      return { ok: true, message: "Review started in this session." };
    } catch {
      return { ok: false, message: "Review could not start." };
    }
  }

  const registration = await ctx.rpc.register(reviewDiffRPC, { options, start });
  return { dispose: () => registration.dispose() };
}
