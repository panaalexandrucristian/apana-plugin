import { makePlanRPC } from "./make-plan-rpc.mjs";

const RECOMMENDED_ROUNDS = 2;

export function setupMakePlanTui(context) {
  const currentSession = () => {
    const route = context.ui.router.current();
    return route?.type === "session" ? route.sessionID : undefined;
  };
  const notify = (message, variant = "info") => context.ui.toast.show({ title: "Make plan", message, variant });
  const rpc = async (method, input, location) => {
    // OpenCode registers RPCs asynchronously the first time a location is opened.
    const deadline = Date.now() + 2_000;
    for (;;) {
      try {
        return await context.client.rpc(makePlanRPC)[method](input, { location });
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

  async function plan(request) {
    const sessionID = currentSession();
    if (!sessionID || running.has(sessionID)) return;
    running.add(sessionID);
    try {
      const location = await sessionLocation(sessionID);
      if (!location || currentSession() !== sessionID) return;
      const moved = () => notify("The session moved. Run Make plan again in its current directory.", "warning");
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
        notify("No configured text model supports the tools that planning needs.", "warning");
        return;
      }
      // One model and one effort for a role; undefined when the user closes a dialog or the session moves meanwhile.
      const choose = async (role) => {
        if (!(await stillHere())) return;
        const modelKey = await select({
          title: `${role} model`,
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
          title: `${role} effort`,
          current: recommend,
          options: ["Default", ...model.variants].map((title, value) => ({
            title, value, ...(value === recommend ? { description: "Recommended" } : {}),
          })),
        });
        if (effort === undefined || !(await stillHere())) return;
        const variant = model.variants[effort - 1];
        return { providerID: model.providerID, modelID: model.id, ...(variant === undefined ? {} : { variant }) };
      };
      const writer = await choose("Plan writer");
      if (!writer) return;
      const reviewer = await choose("Plan reviewer");
      if (!reviewer) return;
      const helpers = await choose("Plan helpers");
      if (!helpers) return;
      if (!(await stillHere())) return;
      const rounds = await select({
        title: "Review rounds",
        current: RECOMMENDED_ROUNDS,
        options: [0, 1, 2, 3, 4, 5].map((value) => ({
          title: value === 0 ? "No review (0 rounds)" : value === 1 ? "1 round" : `${value} rounds`, value,
          ...(value === RECOMMENDED_ROUNDS ? { description: "Recommended" } : {}),
        })),
      });
      if (rounds === undefined || !(await stillHere())) return;
      notify("Planning. Stop it with the session's normal interrupt.");
      const result = await rpc("start", { sessionID, request: request ?? "", writer, reviewer, helpers, rounds }, location);
      if (!result.ok) notify(result.message, "warning");
    } catch {
      notify("Make plan is unavailable. Check that the Apana server plugin is loaded in this project.", "error");
    } finally {
      running.delete(sessionID);
    }
  }

  context.keymap.layer(() => ({
    mode: "global",
    commands: [
      { id: "apana.make-plan", title: "Make plan", group: "Apana", palette: true,
        slash: { name: "apana:plan", arguments: true }, enabled: () => Boolean(currentSession()),
        run: plan },
    ],
  }));
}
