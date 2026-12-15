import { reviewDiffRPC } from "./review-diff-rpc.mjs";

export function setupReviewDiffTui(context) {
  const currentSession = () => {
    const route = context.ui.router.current();
    return route?.type === "session" ? route.sessionID : undefined;
  };
  const notify = (message, variant = "info") => context.ui.toast.show({ title: "Review diff", message, variant });
  const rpc = async (method, input, location) => {
    // OpenCode registers RPCs asynchronously the first time a location is opened.
    const deadline = Date.now() + 2_000;
    for (;;) {
      try {
        return await context.client.rpc(reviewDiffRPC)[method](input, { location });
      } catch (error) {
        if (error?.type !== "rpc.unavailable" || Date.now() >= deadline) throw error;
        await new Promise((resolve) => setTimeout(resolve, 250));
      }
    }
  };
  const sessionLocation = async (sessionID) => {
    try {
      const { location } = await context.client.session.get({ sessionID });
      if (location?.directory) return location;
    } catch {
      // The location is required; the terminal can be attached to a different project.
    }
    notify("The current session directory could not be determined.", "error");
  };
  const running = new Set();
  const key = ({ providerID, id }) => `${providerID}/${id}`;

  async function review(request) {
    const sessionID = currentSession();
    if (!sessionID || running.has(sessionID)) return;
    running.add(sessionID);
    try {
      const location = await sessionLocation(sessionID);
      if (!location || currentSession() !== sessionID) return;
      const moved = () => notify("The session moved. Run Review diff again in its current directory.", "warning");
      const select = async (dialog) => {
        const stop = context.data.on("session.moved", ({ data }) => {
          if (data.sessionID !== sessionID || currentSession() !== sessionID) return;
          context.ui.dialog.clear();
          moved();
        });
        try {
          return await context.ui.dialog.select(dialog);
        } finally {
          stop();
        }
      };
      const stillHere = async () => {
        if (currentSession() !== sessionID) return false;
        const latest = await sessionLocation(sessionID);
        if (currentSession() !== sessionID || !latest) return false;
        if (latest.directory === location.directory && latest.projectID === location.projectID) return true;
        moved();
        return false;
      };
      const { models } = await rpc("options", { sessionID }, location);
      if (!models.length) {
        notify("No configured text model supports the tools that a review needs.", "warning");
        return;
      }
      if (!(await stillHere())) return;
      const modelKey = await select({
        title: "Diff reviewer model",
        current: key(models[0]),
        options: models.map((model, i) => ({
          title: `${model.name} · ${key(model)}`,
          value: key(model),
          ...(i === 0 ? { description: "Recommended" } : {}),
        })),
      });
      if (modelKey === undefined || !(await stillHere())) return;
      const model = models.find((candidate) => key(candidate) === modelKey);
      if (!model) return;
      const recommend = model.variants.indexOf("high") + 1;
      const effort = await select({
        title: "Diff reviewer effort",
        current: recommend,
        options: ["Default", ...model.variants].map((title, value) => ({
          title, value, ...(value === recommend ? { description: "Recommended" } : {}),
        })),
      });
      if (effort === undefined || !(await stillHere())) return;
      const variant = model.variants[effort - 1];
      const reviewer = { providerID: model.providerID, modelID: model.id, ...(variant === undefined ? {} : { variant }) };
      notify("Reviewing. Stop it with the session's normal interrupt.");
      const result = await rpc("start", { sessionID, request: request ?? "", reviewer }, location);
      if (!result.ok) notify(result.message, "warning");
    } catch {
      notify("Review diff is unavailable. Check that the Apana server plugin is loaded in this project.", "error");
    } finally {
      running.delete(sessionID);
    }
  }

  context.keymap.layer(() => ({
    mode: "global",
    commands: [
      { id: "apana.review-diff", title: "Review diff", group: "Apana", palette: true,
        slash: { name: "apana:review", arguments: true }, enabled: () => Boolean(currentSession()),
        run: review },
    ],
  }));
}
