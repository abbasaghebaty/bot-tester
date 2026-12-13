import { logDbFailure } from './observability.js';

// D1 errors are surfaced to callers unchanged. The structured log is only an
// operational side channel; it never includes bound values or player content.
async function guarded(operation, sql, work) {
  try {
    return await work();
  } catch (error) {
    logDbFailure({ operation, sql }, error);
    throw error;
  }
}

export async function all(db, sql, ...args) {
  return guarded('all', sql, () => db.prepare(sql).bind(...args).all()
    .then((result) => result.results || []));
}

export async function first(db, sql, ...args) {
  return guarded('first', sql, () => db.prepare(sql).bind(...args).first());
}

export async function run(db, sql, ...args) {
  return guarded('run', sql, () => db.prepare(sql).bind(...args).run());
}

// D1 batch is transactional; combat mutations that must succeed together use this helper.
export async function batch(db, statements) {
  return guarded('batch', `batch ${statements.length} statements`, () =>
    db.batch(statements.map(({ sql, args = [] }) => db.prepare(sql).bind(...args))));
}
