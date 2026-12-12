export function meterDatabase(database:D1Database) {
  const totals={rowsRead:0,rowsWritten:0,calls:0};
  const originals=new WeakMap<object,D1PreparedStatement>();
  function count<T extends D1Result>(result:T):T {
    totals.rowsRead+=result.meta.rows_read;
    totals.rowsWritten+=result.meta.rows_written;
    return result;
  }
  function wrap(statement:D1PreparedStatement):D1PreparedStatement {
    const wrapped={
      bind:(...values:unknown[])=>wrap(statement.bind(...values)),
      run:async()=>{totals.calls++;return count(await statement.run());},
      all:async()=>{totals.calls++;return count(await statement.all());},
      first:async(column?:string)=>{
        totals.calls++;
        const row=count(await statement.all<Record<string,unknown>>()).results[0];
        return row?(column?row[column]:row):null;
      },
    } as unknown as D1PreparedStatement;
    originals.set(wrapped,statement);
    return wrapped;
  }
  const measured={prepare:(query:string)=>wrap(database.prepare(query)),
    batch:async(statements:D1PreparedStatement[])=>{
      totals.calls++;
      return (await database.batch(statements.map(s=>originals.get(s)??s))).map(count);
    },
  } as unknown as D1Database;
  return {database:measured,totals};
}
