import { WebWorkerMLCEngineHandler } from "./lib/web-llm.js";
const handler = new WebWorkerMLCEngineHandler();
self.onmessage = (msg) => handler.onmessage(msg);
