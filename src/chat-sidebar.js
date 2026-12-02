import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { DATA, readJson, atomicWrite, serial } from './store.js';
import { AgentError } from './agent.js';

const file = path.join(DATA, 'chat-sidebar.json');
const empty = () => ({ chats: {}, sections: [], order: [] });
const validChatKey = /^[\w.-]+\/[\w.-]+#\d{1,9}(?:\/[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})?$/;
export const sidebarKey = (repo, issue, workId) => `${repo.toLowerCase()}#${issue}${workId ? `/${workId}` : ''}`;
export const readSidebar = () => readJson(file, empty());

export function changeSidebar(key, action, data) {
  return serial(file, async () => {
    const state = await readSidebar();
    if (action === 'create-section') {
      const name = String(data.name ?? '').trim();
      if (!name || name.length > 40) throw new AgentError('섹션 이름을 40자 이하로 입력하세요.');
      if (state.sections.some((section) => section.name === name)) throw new AgentError('같은 이름의 섹션이 있습니다.', 409);
      state.sections.push({ id: randomUUID(), name });
    } else {
      if (!validChatKey.test(key ?? '')) throw new AgentError('채팅 주소가 올바르지 않습니다.');
      const chat = (state.chats[key] ??= {});
      switch (action) {
        case 'pin':
        case 'unread':
          if (typeof data.value !== 'boolean') throw new AgentError('채팅 상태 값이 올바르지 않습니다.');
          chat[action === 'pin' ? 'pinned' : 'unread'] = data.value;
          break;
        case 'rename': {
          const name = String(data.name ?? '').trim();
          if (!name || name.length > 70) throw new AgentError('채팅 이름을 70자 이하로 입력하세요.');
          chat.name = name;
          break;
        }
        case 'section':
          if (data.section !== 'main' && !state.sections.some((section) => section.id === data.section)) throw new AgentError('섹션을 찾을 수 없습니다.', 404);
          chat.section = data.section;
          state.order = state.order.filter((item) => item !== key);
          break;
        case 'move-after': {
          const order = data.order;
          const target = data.target;
          if (!Array.isArray(order) || order.length > 2000 || !order.every((item) => typeof item === 'string' && validChatKey.test(item))
            || new Set(order).size !== order.length || order.indexOf(target) < 0 || order[order.indexOf(target) + 1] !== key) {
            throw new AgentError('채팅 순서가 올바르지 않습니다.');
          }
          const destination = state.chats[target] ?? {};
          if (destination.visibility || !!chat.pinned !== !!destination.pinned) throw new AgentError('표시 상태가 같은 채팅 아래로만 옮길 수 있습니다.', 409);
          chat.section = destination.section ?? 'main';
          const moved = new Set(order);
          state.order = [...state.order.filter((item) => !moved.has(item)), ...order];
          break;
        }
        case 'archive': chat.visibility = 'archived'; break;
        case 'delete': chat.visibility = 'deleted'; break;
        case 'restore': delete chat.visibility; break;
        default: throw new AgentError('알 수 없는 채팅 메뉴 동작입니다.');
      }
    }
    await atomicWrite(file, state);
    return state;
  });
}
