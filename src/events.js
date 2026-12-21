import { EventEmitter } from 'node:events';

// Process-wide event bus; the SSE endpoint relays these to browsers.
export const bus = new EventEmitter();
bus.setMaxListeners(200);
