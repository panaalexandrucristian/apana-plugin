// OpenCode server entry of apana (OpenCode 2.4.x; Claude Code uses its own manifest and hooks, see .claude-plugin/ and hooks/).
// logic-test-debug is set up on its own: a failure of the larger integration below must not take it away, and the other way round.
// A failure is isolated in each part: a separate dynamic import, a fixed diagnostic and no raw error text.
export default {
  id: "apana",
  async setup(ctx) {
    try {
      const { setupLogicTestDebug } = await import("./private/logic-test-debug/opencode.mjs");
      await setupLogicTestDebug(ctx, process.env);
    } catch {
      console.warn("[logic-test-debug] activation unavailable");
    }
    // The automatic handoff stands apart too, and comes before setupApana so that its compaction hook is the first one asked.
    let auto;
    try {
      const { setupAuto } = await import("./private/opencode-auto/server.mjs");
      auto = await setupAuto(ctx, process.env);
    } catch {
      console.warn("[apana] the automatic handoff is unavailable");
    }
    let apana;
    let advisor;
    try {
      const { setupApana } = await import("./private/opencode/plugin.mjs");
      apana = await setupApana(ctx, process.env, { onContext: (event) => advisor?.onContext(event) });
    } catch {
      // setupApana has already undone what it registered: no skill is left without the hooks it needs.
      console.warn("[apana] the OpenCode integration is unavailable; nothing of it was left registered");
      return;
    }
    try {
      const { setupAdvisor } = await import("./private/opencode/advisor.mjs");
      advisor = await setupAdvisor(ctx, process.env);
    } catch {
      console.warn("[apana] Advisor is unavailable");
    }
    let makePlan;
    try {
      const { setupMakePlan } = await import("./private/opencode/make-plan.mjs");
      makePlan = await setupMakePlan(ctx);
    } catch {
      console.warn("[apana] Make plan is unavailable");
    }
    let fileSummary;
    try {
      const { setupFileSummary } = await import("./private/opencode/file-summary.mjs");
      fileSummary = await setupFileSummary(ctx);
    } catch {
      console.warn("[apana] Make plan's file-summary agent is unavailable");
    }
    let reviewDiff;
    try {
      const { setupReviewDiff } = await import("./private/opencode/review-diff.mjs");
      reviewDiff = await setupReviewDiff(ctx);
    } catch {
      console.warn("[apana] Review diff is unavailable");
    }
    let connectOpenRouter;
    try {
      const { setupConnectOpenRouter } = await import("./private/opencode/connect-openrouter-server.mjs");
      connectOpenRouter = await setupConnectOpenRouter(ctx, process.env);
    } catch {
      console.warn("[apana] Connect OpenRouter is unavailable");
    }
    // search_read is on unless APANA_SEARCH_READ=0 and stands apart from setupApana: its failure undoes only itself.
    let searchRead;
    try {
      const { setupSearchRead } = await import("./private/opencode/search-read.mjs");
      searchRead = await setupSearchRead(ctx, process.env);
    } catch {
      console.warn("[apana] search_read is unavailable");
    }
    return async () => {
      try {
        apana.dispose();
        await auto?.dispose();
        await advisor?.dispose();
        await makePlan?.dispose();
        await fileSummary?.dispose();
        await reviewDiff?.dispose();
        await connectOpenRouter?.dispose();
      } finally {
        await searchRead?.dispose();
      }
    };
  },
};
