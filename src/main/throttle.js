'use strict';

/**
 * Limitador de velocidade (token bucket).
 * getRate() retorna a taxa em bytes/s — 0 ou null = ilimitado (inclusive
 * quando o modo turbo está ativo). As chamadas são serializadas para que
 * várias conexões dividam a mesma banda.
 */
class TokenBucket {
  constructor(getRate) {
    this.getRate = getRate;
    this.avail = 0;
    this.ts = Date.now();
    this.chain = Promise.resolve();
  }

  _refill(rate) {
    const now = Date.now();
    this.avail = Math.min(rate, this.avail + ((now - this.ts) / 1000) * rate);
    this.ts = now;
  }

  /** Aguarda até haver "n" bytes de cota. Sem limite configurado, retorna já. */
  take(n) {
    const rate = this.getRate();
    if (!rate || rate <= 0) return Promise.resolve();
    this.chain = this.chain.then(async () => {
      let r = this.getRate();
      if (!r || r <= 0) return;
      this._refill(r);
      while (this.avail < 0) {
        await new Promise(res => setTimeout(res, Math.min(1000, (-this.avail / r) * 1000 + 5)));
        r = this.getRate();
        if (!r || r <= 0) { this.avail = 0; return; }
        this._refill(r);
      }
      this.avail -= n; // permite saldo negativo p/ chunks maiores que a taxa
    });
    return this.chain;
  }
}

/**
 * Transform que aplica o limite do balde ao fluxo (uploads).
 * bucket pode ser null → passa direto.
 */
function throttleStream(bucket) {
  const { Transform } = require('stream');
  return new Transform({
    async transform(chunk, _enc, cb) {
      try {
        if (bucket) await bucket.take(chunk.length);
        cb(null, chunk);
      } catch (err) { cb(err); }
    }
  });
}

/**
 * Compõe vários baldes: take(n) só libera quando TODOS liberarem — usado para
 * aplicar o limite global E o limite individual da transferência juntos.
 */
function combined(buckets) {
  const active = (buckets || []).filter(Boolean);
  if (active.length === 1) return active[0];
  return { take: (n) => Promise.all(active.map(b => b.take(n))) };
}

module.exports = { TokenBucket, throttleStream, combined };
