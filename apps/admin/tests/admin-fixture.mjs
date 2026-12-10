import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { setImmediate } from 'node:timers/promises';
import vm from 'node:vm';

// Small DOM double for deterministic request-race testing; no production API mocks.
class Element {
  constructor(tag) { this.tag = tag; this.children = []; this.attributes = {}; this.dataset = {}; this.events = {}; this._text = ''; }
  set textContent(value) { this._text = String(value); this.children = []; }
  get textContent() { return this._text + this.children.map(child => child.textContent).join(''); }
  append(...children) { this.children.push(...children); }
  replaceChildren(...children) { this._text = ''; this.children = children; }
  setAttribute(name, value) { this.attributes[name] = value; }
  removeAttribute(name) { delete this.attributes[name]; }
  addEventListener(name, callback) { this.events[name] = callback; }
  all() { return [this, ...this.children.flatMap(child => child.all())]; }
}

export async function fixture() {
  const body = new Element('body'), app = new Element('div'), notice = new Element('div'); app.id = 'app'; notice.id = 'notice'; body.append(app, notice);
  const document = {
    body,
    createElement: tag => new Element(tag),
    querySelector: selector => body.all().find(element => element.id === selector.slice(1)),
    querySelectorAll: selector => body.all().filter(element => selector === '[data-page]' ? element.dataset.page : element.tag === selector),
  };
  const requests = [];
  const context = vm.createContext({ document, Intl, Date, URL, location: { origin: 'https://g.4mr.cn' }, setTimeout, clearTimeout, fetch: url => new Promise(resolve => requests.push({ url, respond(data, status = 200) { resolve({ ok: status >= 200 && status < 300, status, json: async () => data }); } })) });
  vm.runInContext(await readFile(new URL('../public/statistics.js', import.meta.url), 'utf8'), context);
  vm.runInContext(await readFile(new URL('../public/admin.js', import.meta.url), 'utf8'), context);
  assert.equal(requests[0].url, '/api/v1/admin/session'); requests[0].respond({ ok: true }); await setImmediate();
  requests[1].respond({ users: 0, verifiedUsers: 0, boundDevices: 0, submittedRuns: 0 }); await setImmediate();
  return { body, app, requests, context, click(label) {
    const option = body.all().find(element => element.tag === 'button' && element.textContent === label);
    assert.ok(option, 'button exists: ' + label); option.events.click();
  } };
}
