import { advisorRPC } from "./advisor-rpc.mjs";

export function setupAdvisorTui(context) {
  const currentSession = () => {
    const route = context.ui.router.current();
    return route?.type === "session" ? route.sessionID : undefined;
  };
  const notify = (message, variant = "info") => context.ui.toast.show({ title: "Advisor", message, variant });
  const rpc = async (method, input, location) => {
    // OpenCode registers RPCs asynchronously the first time a location is opened.
    const deadline = Date.now() + 2_000;
    for (;;) {
      try {
        return await context.client.rpc(advisorRPC)[method](input, { location });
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
  const selecting = new Set();

  async function consult(question) {
    const sessionID = currentSession();
    if (!sessionID || selecting.has(sessionID)) return;
    selecting.add(sessionID);
    try {
      const location = await sessionLocation(sessionID);
      if (!location || currentSession() !== sessionID) return;
      const moved = () => notify("The session moved. Run Consult Advisor again in its current directory.", "warning");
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
        notify("No configured text model supports the Advisor's read tools.", "warning");
        return;
      }
      if (!(await stillHere())) return;
      const key = ({ providerID, id }) => `${providerID}/${id}`;
      const modelKey = await select({
        title: "Advisor model",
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
        title: "Advisor effort",
        current: recommend,
        options: ["Default", ...model.variants].map((title, value) => ({
          title, value, ...(value === recommend ? { description: "Recommended" } : {}),
        })),
      });
      if (effort === undefined || !(await stillHere())) return;
      const variant = model.variants[effort - 1];
      notify("Consulting. Use /apana:advisor-cancel to stop.");
      const result = await rpc("consult", {
        sessionID, providerID: model.providerID, modelID: model.id, question: question ?? "",
        ...(variant === undefined ? {} : { variant }),
      }, location);
      if (!result.ok) notify(result.message, "warning");
    } catch {
      notify("Advisor is unavailable. Check that the Apana server plugin is loaded in this project.", "error");
    } finally {
      selecting.delete(sessionID);
    }
  }

  async function cancel() {
    const sessionID = currentSession();
    if (!sessionID) return;
    try {
      const location = await sessionLocation(sessionID);
      if (!location || currentSession() !== sessionID) return;
      if (!(await rpc("cancel", { sessionID }, location)).cancelled) notify("No advisor is running for this session.");
    } catch {
      notify("Could not reach the Advisor server plugin.", "error");
    }
  }

  context.keymap.layer(() => ({
    mode: "global",
    commands: [
      { id: "apana.advisor", title: "Consult Advisor", group: "Apana", palette: true,
        slash: { name: "apana:advisor", arguments: true }, enabled: () => Boolean(currentSession()),
        run: consult },
      { id: "apana.advisor.cancel", title: "Cancel Advisor", group: "Apana", palette: true,
        slash: { name: "apana:advisor-cancel" }, enabled: () => Boolean(currentSession()),
        run: cancel },
    ],
  }));
}
