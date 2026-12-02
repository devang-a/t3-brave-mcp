// Adapted from T3 Code CdpRelay.ts (MIT); see THIRD_PARTY_NOTICES.md.
// Electron allows one debugger per webContents; share the manager's attachment.

                                 
                  
                   
                                    
                                  
                                                                                            
                   
                        
                                                     
                                                                            
                                           
                             
                               
                                   
                                                                                     
                                                                    
 

                                     
                                          
                                                                                           
 

                      
                      
                          
                                            
                              
 

const isCommand = (value         )                      =>
  typeof value === "object" &&
  value !== null &&
  typeof (value                    ).id === "number" &&
  typeof (value                        ).method === "string";

// CDP values are plain JSON data, so their serialized size can be bounded before
// JSON.stringify allocates it. A string counts at its length unless it holds a
// character JSON may escape, which can take six code units.
const MAX_CDP_PAYLOAD_SIZE = 64 * 1024 * 1024;
const MAY_ESCAPE = /[^\x20\x21\x23-\x5b\x5d-\ud7ff\ue000-\uffff]/;
const serializedSize = (text        ) =>
  (MAY_ESCAPE.test(text) ? text.length * 6 : text.length) + 3;

const fitsPayloadBudget = (message         ) => {
  let remaining = MAX_CDP_PAYLOAD_SIZE;
  const visit = (value         )          => {
    remaining -= typeof value === "string" ? serializedSize(value) : 26;
    if (remaining < 0) return false;
    if (typeof value !== "object" || value === null) return true;
    if (Array.isArray(value)) return value.every(visit);
    return Object.entries(value).every(([key, item]) => {
      remaining -= serializedSize(key);
      return visit(item);
    });
  };
  return visit(message);
};

const BROWSER_CONTEXT_ID = "t3-preview";
const ANNOUNCE = Symbol("announce");
const PAGE_SESSION_ID = "t3-preview-page";

const ACKNOWLEDGED = new Set([
  "Target.setDiscoverTargets",
  "Browser.grantPermissions",
  "Browser.resetPermissions",
  "Browser.cancelDownload",
]);

export function createCdpRelayConnection(
  target                ,
  write                           ,
  close            ,
)                     {
  let closed = false;
  const send = (message                         ) => {
    if (closed) return;
    if (fitsPayloadBudget(message)) {
      write(JSON.stringify(message));
      return;
    }
    // An error reply fails only that command. A dropped event would leave
    // Playwright out of step with the page, so the relay closes instead.
    if (typeof message["id"] === "number") {
      write(
        JSON.stringify({
          id: message["id"],
          error: { code: -32000, message: "CDP payload too large" },
          ...(message["sessionId"] === undefined ? {} : { sessionId: message["sessionId"] }),
        }),
      );
      return;
    }
    closed = true;
    close();
  };
  let attached = false;
  let downloadEventsEnabled = false;
  /** Relay-created page sessions share one real debugger; child frame sessions retain their own ids. */
  const sessions = new Map                            ([[PAGE_SESSION_ID, "page"]]);
  let sessionSequence = 0;
  const newSession = (kind                    ) => {
    const sessionId = `t3-preview-${kind}-${++sessionSequence}`;
    sessions.set(sessionId, kind);
    return sessionId;
  };
  const targetInfo = async () => ({
    targetId: await target.targetId(),
    type: "page",
    title: target.title(),
    url: target.url(),
    attached: true,
    canAccessOpener: false,
    browserContextId: BROWSER_CONTEXT_ID,
  });

  const browserCommand = async (command            )                   => {
    if (ACKNOWLEDGED.has(command.method)) return {};
    switch (command.method) {
      case "Browser.setDownloadBehavior": {
        // chrome.debugger cannot issue browser-level download commands (including
        // the deprecated Page.setDownloadBehavior). Acknowledge Playwright's
        // connection-time setup; Brave retains its own download settings.
        downloadEventsEnabled = false;
        return {};
      }
      case "Browser.getVersion":
        return {
          protocolVersion: "1.3",
          product: "Chrome/156.0.0.0",
          revision: "",
          userAgent: target.userAgent(),
          jsVersion: "",
        };
      case "Target.getTargetInfo":
        return {
          targetInfo: {
            targetId: "browser",
            type: "browser",
            title: "",
            url: "",
            attached: true,
            canAccessOpener: false,
          },
        };
      case "Target.getBrowserContexts":
        return { browserContextIds: [] };
      case "Target.getTargets":
        return { targetInfos: [await targetInfo()] };
      case "Target.attachToBrowserTarget":
        return { sessionId: newSession("browser") };
      case "Target.attachToTarget": {
        const targetId = command.params?.["targetId"];
        if (targetId !== (await target.targetId()))
          throw new Error("Only this preview tab's page can be attached.");
        return { sessionId: newSession("page") };
      }
      case "Target.detachFromTarget": {
        const sessionId = command.params?.["sessionId"];
        if (typeof sessionId === "string" && sessionId !== PAGE_SESSION_ID) {
          sessions.delete(sessionId);
          target.sessionDetached?.(sessionId);
        }
        return {};
      }
      case "Target.setAutoAttach": {
        if (attached) return {};
        attached = true;
        const info = await targetInfo();
        return {
          [ANNOUNCE]: {
            method: "Target.attachedToTarget",
            params: { sessionId: PAGE_SESSION_ID, targetInfo: info, waitingForDebugger: false },
          },
        };
      }
      default:
        throw new Error(`Not supported for a shared Brave tab: ${command.method}`);
    }
  };

  let runtimeReset                              ;
  const frameTreeInFlight = new Map();

  const pageCommand = (command            )                   => {
    const child = sessions.get(command.sessionId ) === "page" ? undefined : command.sessionId;
    const owner =
      child === undefined && command.sessionId !== PAGE_SESSION_ID ? command.sessionId : undefined;
    // Child frames/workers pause on auto-attach until resumed; only the main page can skip this command.
    if (command.method === "Runtime.runIfWaitingForDebugger" && child === undefined) {
      return Promise.resolve({});
    }
    // Forward focus emulation to Brave so unfocused/background tabs do not stall Playwright
    // stability checks (requestAnimationFrame); avoid disabling while peer clients remain attached.
    if (command.method === "Emulation.setFocusEmulationEnabled") {
      if (command.params?.enabled === false && target.focusEmulationDisableAllowed && !target.focusEmulationDisableAllowed()) {
        return Promise.resolve({});
      }
      return target.send(command.method, command.params ?? {}, child, owner).catch(() => ({}));
    }
    // Coordinate Runtime.enable across shared clients when the host provides context caching,
    // so joining clients receive live execution contexts without calling Runtime.disable on peer sessions.
    if (command.method === "Runtime.enable" && child === undefined) {
      if (typeof target.runtimeEnable === "function") {
        const waitFrameTree = frameTreeInFlight.get(command.sessionId);
        const runEnable = () => {
          if (closed) return Promise.resolve({});
          return target.runtimeEnable((method, params) =>
            send({ method, params, sessionId: command.sessionId }),
          );
        };
        return waitFrameTree ? waitFrameTree.then(runEnable, runEnable) : runEnable();
      }
      runtimeReset ??= target.send("Runtime.disable", {}, undefined, owner).catch(() => undefined);
      return runtimeReset.then(() =>
        target.send(command.method, command.params ?? {}, undefined, owner),
      );
    }
    if (command.method === "Runtime.disable" && child === undefined && typeof target.runtimeDisable === "function") {
      return target.runtimeDisable();
    }
    return target.send(command.method, command.params ?? {}, child, owner);
  };

  return {
    receive: (raw) => {
      if (closed) return;
      let command         ;
      try {
        command = JSON.parse(raw);
      } catch {
        return;
      }
      if (!isCommand(command)) return;
      const result =
        command.sessionId === undefined || sessions.get(command.sessionId) === "browser"
          ? browserCommand(command)
          : pageCommand(command);
      const route = command.sessionId === undefined ? {} : { sessionId: command.sessionId };
      let resolveFrameTree;
      let frameTreePromise;
      if (command.method === "Page.getFrameTree" && command.sessionId !== undefined) {
        frameTreePromise = new Promise((resolve) => {
          resolveFrameTree = resolve;
        });
        frameTreeInFlight.set(command.sessionId, frameTreePromise);
      }
      const finishFrameTree = () => {
        if (!resolveFrameTree) return;
        if (frameTreeInFlight.get(command.sessionId) === frameTreePromise) {
          frameTreeInFlight.delete(command.sessionId);
        }
        resolveFrameTree();
      };
      // Reply as commands finish so slow commands cannot block later replies.
      void result.then(
        (value) => {
          const announce =
            typeof value === "object" && value !== null && ANNOUNCE in value
              ? (value                                           )[ANNOUNCE]
              : undefined;
          send({ id: command.id, result: announce ? {} : (value ?? {}), ...route });
          if (announce) send(announce);
          finishFrameTree();
        },
        (cause         ) => {
          send({
            id: command.id,
            error: {
              code: -32000,
              message: cause instanceof Error ? cause.message : String(cause),
            },
            ...route,
          });
          finishFrameTree();
        },
      );
    },
    event: (method, params, sessionId) => {
      if (!attached) return;
      if (method.startsWith("Page.download")) method = method.replace("Page.", "Browser.");
      // Download events are the browser's; Playwright listens on its root session.
      if (method.startsWith("Browser.download")) {
        if (downloadEventsEnabled) send({ method, params });
        return;
      }
      // Electron reports the page's own events with an empty session id.
      if (sessionId) {
        send({ method, params, sessionId });
        return;
      }
      for (const [id, kind] of sessions)
        if (kind === "page") send({ method, params, sessionId: id });
    },
    close: () => {
      closed = true;
    },
  };
}
