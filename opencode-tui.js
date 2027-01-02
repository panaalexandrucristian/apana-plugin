export default {
  id: "apana.tui",
  async setup(context) {
    let auto;
    try {
      const { setupAutoTui } = await import("./private/opencode-auto/tui.mjs");
      // The sidebar line is optional: if its module does not load, marking and following work without it.
      const sidebar = await import("./private/opencode-auto/sidebar.tsx").then((m) => m.registerSidebar, () => undefined);
      auto = await setupAutoTui(context, process.env, { sidebar });
      // Only once the new part works is the old install removed.
      const { removeLegacy } = await import("./private/opencode-auto/legacy.mjs");
      void removeLegacy(process.env).then((output) => output && auto.log(`removed the old opencode-auto install: ${output.trim()}`));
    } catch {
      console.warn("[apana] the automatic handoff is unavailable in this terminal");
    }
    try {
      const { makeDefaultOnce } = await import("./skills/opencode-agent-prompt/scripts/agent-prompt.mjs");
      makeDefaultOnce(process.env);
    } catch {
      console.warn("[apana] apana-build was not made the default agent");
    }
    try {
      const { setupAdvisorTui } = await import("./private/opencode/advisor-tui.mjs");
      setupAdvisorTui(context);
    } catch {
      console.warn("[apana] the Advisor command is unavailable in this terminal");
    }
    try {
      const { setupMakePlanTui } = await import("./private/opencode/make-plan-tui.mjs");
      setupMakePlanTui(context);
    } catch {
      console.warn("[apana] the Make plan command is unavailable in this terminal");
    }
    try {
      const { setupReviewDiffTui } = await import("./private/opencode/review-diff-tui.mjs");
      setupReviewDiffTui(context);
    } catch {
      console.warn("[apana] the Review diff command is unavailable in this terminal");
    }
    try {
      const { setupConnectOpenRouterTui } = await import("./private/opencode/connect-openrouter-tui.mjs");
      setupConnectOpenRouterTui(context);
    } catch {
      console.warn("[apana] the Connect OpenRouter commands are unavailable in this terminal");
    }
    return () => auto?.dispose();
  },
};
