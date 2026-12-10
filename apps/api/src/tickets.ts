import { createClient } from 'redis';
import { ApiError, type Binding, type Tickets } from './domain.ts';
export class RedisTickets implements Tickets {
  client: ReturnType<typeof createClient>;
  constructor(url: string) {
    this.client = createClient({ url, disableOfflineQueue: true, socket: { connectTimeout: 5000, reconnectStrategy: retries => Math.min(retries * 200, 3000) } });
    this.client.on('error', () => { /* Do not log Redis URLs or credentials. Health reports availability. */ });
  }
  async connect() { await this.client.connect(); }
  async ping() { await this.client.ping(); }
  async put(ticketHash: string, binding: Binding, ttl: number) { await this.client.set('leqi:bind:' + ticketHash, JSON.stringify(binding), { EX: ttl }); }
  async take(ticketHash: string) { const raw = await this.client.getDel('leqi:bind:' + ticketHash); return raw ? JSON.parse(raw) as Binding : null; }
  async reserveDeviceNonce(bindingId: string, nonce: string, ttl: number) {
    return await this.client.set('leqi:device-nonce:' + bindingId + ':' + nonce, '1', { NX: true, EX: ttl }) === 'OK';
  }
  async limit(key: string, count: number, seconds: number) {
    const used = Number(await this.client.eval("local n=redis.call('INCR',KEYS[1]); if n==1 then redis.call('EXPIRE',KEYS[1],ARGV[1]); end; return n", { keys: ['leqi:rate:' + key], arguments: [String(seconds)] }));
    if (used > count) throw new ApiError(429, 'TOO_MANY_REQUESTS', '操作太频繁，请稍后重试');
  }
}
