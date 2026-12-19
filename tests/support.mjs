/**
 * Shared test doubles for the carousel tests.
 *
 * The credential plane is exercised against an in-memory fake of the
 * `ctx.credentials` seam (readRecord/modifyRecord/deleteRecord plus the
 * `credentials/record-updated` fan-out), never a real DSH home: the tests
 * must not touch `$DSH_HOME/.credentials.yaml`. The fake mirrors the real
 * semantics the engine relies on: `modifyRecord` is the only write path,
 * `mutate` sees the current record (or undefined), returning undefined
 * leaves the entry untouched, and the update event fans out after commit.
 */

/** Synthetic OAuth credential factory — never real token material. */
export function cred(overrides = {}) {
  return {
    type: 'oauth',
    access: 'test-access-token',
    refresh: 'test-refresh-token',
    expires: 1_900_000_000_000,
    accountId: 'test-account',
    ...overrides,
  }
}

/**
 * Build an in-memory credential store fake over the record seam.
 * @param initial - optional `{key: CredentialRecord}` seed.
 * @returns the store plus recorded calls and an event emitter handle.
 */
export function makeCredentialStore(initial = {}) {
  const records = new Map(Object.entries(initial))
  const listeners = []
  const calls = { modifyRecord: [], deleteRecord: [] }
  const store = {
    records,
    calls,
    async readRecord(key) {
      const record = records.get(key)
      return record === undefined ? undefined : structuredClone(record)
    },
    async describeRecord(key) {
      const record = records.get(key)
      return { configured: record !== undefined, kind: record?.kind, writable: true }
    },
    async listRecords() {
      return [...records.entries()].map(([key, record]) => ({ key, kind: record.kind }))
    },
    async modifyRecord(key, mutate) {
      calls.modifyRecord.push(key)
      const current = records.get(key)
      const next = await mutate(current === undefined ? undefined : structuredClone(current))
      if (next === undefined) return current
      records.set(key, next)
      // Fan out after commit, synchronously — like the real provider's
      // contained dispatch — so suppression/loop-guard races are testable.
      for (const listener of [...listeners]) listener(key)
      return structuredClone(next)
    },
    async deleteRecord(key) {
      calls.deleteRecord.push(key)
      const existed = records.delete(key)
      if (existed) for (const listener of [...listeners]) listener(key)
    },
    on(event, callback) {
      if (event !== 'credentials/record-updated') throw new Error(`unexpected event ${event}`)
      listeners.push(callback)
      return () => listeners.splice(listeners.indexOf(callback), 1)
    },
    /** Fire an external (not store-initiated) record update, e.g. pi-ai refresh. */
    async emitRecordUpdated(key) {
      for (const listener of [...listeners]) listener(key)
    },
  }
  return store
}

/**
 * Build a minimal plugin context over a credential store fake.
 * @param store - the store fake from {@link makeCredentialStore}.
 * @returns `{ctx, logs}` with logger capture.
 */
export function makeCtx(store) {
  const logs = { debug: [], info: [], warn: [], error: [] }
  const listeners = new Map()
  const effectDisposers = []
  const ctx = {
    credentials: store,
    logger: {
      debug: (message) => logs.debug.push(message),
      info: (message) => logs.info.push(message),
      warn: (message) => logs.warn.push(message),
      error: (message) => logs.error.push(message),
    },
    on(event, callback) {
      const list = listeners.get(event) ?? []
      list.push(callback)
      listeners.set(event, list)
      return () => {
        const list2 = listeners.get(event) ?? []
        const index = list2.indexOf(callback)
        if (index >= 0) list2.splice(index, 1)
      }
    },
    effect(fn, _label) {
      const dispose = fn()
      effectDisposers.push(dispose)
      return dispose
    },
  }
  const fire = (event, ...args) => {
    for (const callback of [...(listeners.get(event) ?? [])]) callback(...args)
  }
  return { ctx, logs, listeners, effectDisposers, fire }
}

/**
 * Build a synthetic JWT whose payload carries the given claims: enough
 * structure for the import mapper's base64url decoding, with fake values.
 * @param claims - the payload claims to encode.
 * @returns a `header.payload.signature` string.
 */
export function fakeJwt(claims) {
  const encode = (value) => Buffer.from(JSON.stringify(value)).toString('base64url')
  return `${encode({ alg: 'none', typ: 'JWT' })}.${encode(claims)}.test-signature`
}

/**
 * Bridge a store fake's post-commit fan-out into a mock context's event
 * listeners, so `store.modifyRecord(...)` delivers `record-updated` the way
 * the real provider delivers it to `ctx.on`.
 * @param store - the store fake.
 * @param harness - the mock-context harness from {@link makeCtx}.
 */
export function wireStoreToCtx(store, harness) {
  store.on('credentials/record-updated', (key) => harness.fire('credentials/record-updated', key))
}

/** Wait for pending microtasks/timers to settle. */
export function tick() {
  return new Promise((resolve) => setImmediate(resolve))
}