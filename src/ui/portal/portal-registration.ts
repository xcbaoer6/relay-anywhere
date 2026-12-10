import type { SessionProbe } from '../../ports/host-transport.js';
import {
  SessionRegistrationError,
  type SessionRegistry,
  type StoredSession,
} from '../../ports/session-store.js';
import { all, find, icon } from '../shared/dom.js';
import { tr } from '../shared/i18n.js';
import { probeMessage } from './portal-dashboard.js';

export function bindRegistration(
  root: HTMLElement,
  registry: SessionRegistry,
  registered: (session: StoredSession) => Promise<SessionProbe>,
  feedback: (message: string) => void,
): void {
  const form = find<HTMLFormElement>(root, '#addForm');
  const popover = find(root, '#addPop');
  const button = find<HTMLButtonElement>(form, '[data-submit]');
  const formError = (text: string, field?: 'token' | 'engineUrl') => {
    const error = find(form, '[data-token-err]');
    error.textContent = text;
    error.hidden = !text;
    find(form, '#f-token').setAttribute('aria-invalid', String(field === 'token'));
    find(form, '#f-addr').setAttribute('aria-invalid', String(field === 'engineUrl'));
  };

  for (const add of all(root, '[data-open-add]')) {
    add.addEventListener('click', () => popover.showPopover());
  }
  popover.addEventListener('toggle', (event) => {
    if (event.newState === 'closed') {
      form.reset();
      formError('');
    }
  });
  for (const field of all(form, '#f-token, #f-addr')) {
    field.addEventListener('input', () => formError(''));
  }
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (button.disabled) return;
    formError('');
    button.disabled = true;
    button.innerHTML = `<span class="spin"></span>${tr('兔兔正在探测…')}`;
    try {
      const session = await registry.register(new FormData(form));
      form.reset();
      const result = await registered(session);
      if (popover.matches(':popover-open')) popover.hidePopover();
      if (!result.reachable) {
        feedback(
          session.engineUrl
            ? tr('异源引擎无法通过网页探测，可进入观看尝试连接。')
            : probeMessage(result.reason),
        );
      }
    } catch (error) {
      if (error instanceof SessionRegistrationError) {
        formError(
          error.field === 'token'
            ? tr('令牌要 64 位十六进制，好像没复制全')
            : tr('请填写 HTTPS 引擎地址，同源部署可留空'),
          error.field,
        );
        find(form, error.field === 'token' ? '#f-token' : '#f-addr').focus();
      } else formError(tr('保存会话失败，请检查浏览器存储。'));
    } finally {
      button.disabled = false;
      button.innerHTML = `${icon('sparkle')}${tr('添加并探测')}`;
    }
  });
}
