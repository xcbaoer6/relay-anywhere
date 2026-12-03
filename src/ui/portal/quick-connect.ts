// Quick connect: paste an engine address (optional) + session token, get a
// stored session. The token goes straight into the vault via the add
// callback; this component keeps no copy after submit.
import { define, emit } from '../shared/dom.js';
import { isSessionToken } from '../shared/format.js';

class QuickConnect extends HTMLElement {
  private error = '';

  connectedCallback(): void {
    this.render();
  }

  private render(): void {
    this.innerHTML = `
      <form class="quick-form" novalidate>
        <label>会话名称（可选）
          <input name="label" placeholder="例如：Office desktop" autocomplete="off" />
        </label>
        <label>引擎地址（同源部署可留空）
          <input name="engineUrl" placeholder="https://engine.example.com" autocomplete="off" />
        </label>
        <label>会话令牌
          <input name="token" placeholder="64 位十六进制会话令牌" autocomplete="off" spellcheck="false" />
        </label>
        <p class="form-error">${this.error}</p>
        <button class="primary" type="submit">添加并探测</button>
      </form>`;
    this.querySelector('form')!.addEventListener('submit', (event) => {
      event.preventDefault();
      const form = new FormData(event.target as HTMLFormElement);
      const label = String(form.get('label') ?? '').trim();
      const engineUrl = String(form.get('engineUrl') ?? '').trim().replace(/\/$/, '');
      const token = String(form.get('token') ?? '').trim();
      if (!isSessionToken(token)) {
        this.error = '令牌格式不正确：应为 64 位十六进制会话令牌。';
        this.render();
        return;
      }
      if (engineUrl && !/^https?:\/\//.test(engineUrl)) {
        this.error = '引擎地址需以 http:// 或 https:// 开头。';
        this.render();
        return;
      }
      this.error = '';
      emit(this, 'quick-connect', { label, engineUrl, token });
      (event.target as HTMLFormElement).reset();
    });
  }
}

define('ra-quick-connect', QuickConnect);
