export default {
  id: "apana.tui",
  async setup(context) {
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
  },
};
