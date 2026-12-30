import { EventEmitter } from 'node:events';

// Tells a member's open screens that something changed, so they update right
// away. Works within one server; screens also check on a slow timer as a backup.
const emitter = new EventEmitter();
emitter.setMaxListeners(0);

export function notifyMember(userId, event) {
  emitter.emit(userId, event);
}

export function onMemberEvent(userId, handler) {
  emitter.on(userId, handler);
  return () => emitter.off(userId, handler);
}
