import { expect, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import { containers } from "@tearleads/api-shared/schema";
import { compareCanonicalStrings } from "@tearleads/crypto";
import { inArray, sql } from "drizzle-orm";
import { discoveryWatermark, uuidWatermarkPredicate } from "./syncPaging";

test("uuidWatermarkPredicate matches pre-deploy text order across hex boundaries, normalizes uppercase cursors, and replays non-UUID cursors from the start", async () => {
  const organizationId = crypto.randomUUID();
  const parentId = crypto.randomUUID();
  const baseOrder = 900_000_000n;
  // Cover digit-to-hex transitions ('09...' < '0a...') and identical discovery_order ties.
  // The leading groups decide the order. The last group is new on every run,
  // because the database is shared with every other file in the process and a
  // fixed primary key collides with any row another test left under it.
  const suffix = crypto.randomUUID().slice(-12);
  const ids = [
    `00000000-0000-4000-8000-${suffix}`,
    `09ffffff-ffff-4fff-8fff-${suffix}`,
    `0a000000-0000-4000-8000-${suffix}`,
    `ffffffff-ffff-4fff-8fff-${suffix}`,
  ];
  expect([...ids].sort(compareCanonicalStrings)).toEqual(ids);

  await db.insert(containers).values(
    ids.map((id) => ({
      id,
      organizationId,
      parentId,
    })),
  );
  // Pin identical discovery_order values after the insert trigger runs so the
  // composite `(discovery_order, id)` tie-breaker is exercised directly.
  await db.execute(sql`
    update ${containers}
    set discovery_order = ${baseOrder.toString()}::bigint
    where organization_id = ${organizationId}::uuid
  `);

  const pageFrom = async (
    watermarkId: string | null,
    limit: number,
  ): Promise<string[]> => {
    const watermark =
      watermarkId === null
        ? null
        : { id: watermarkId, updatedAt: "2026-11-30T00:00:00.000000Z" };
    const result = await db.execute(sql`
      select c.id::text as id
      from ${containers} c
      where c.organization_id = ${organizationId}::uuid
        ${uuidWatermarkPredicate(sql`c.discovery_order`, sql`c.id`, watermark)}
      order by c.discovery_order asc, c.id asc
      limit ${limit}
    `);
    return result.rows.map((row) => String((row as { id: string }).id));
  };

  try {
    // Full scan order matches text COLLATE "C" order.
    const textOrdered = await db.execute(sql`
      select c.id::text as id
      from ${containers} c
      where c.organization_id = ${organizationId}::uuid
      order by c.discovery_order asc, c.id::text asc
    `);
    expect(
      textOrdered.rows.map((row) => String((row as { id: string }).id)),
    ).toEqual(ids);
    expect(await pageFrom(null, 10)).toEqual(ids);

    // Multi-page continuation across '09ffffff...' -> '0a000000...' boundary.
    const collected: string[] = [];
    let cursorId: string | null = null;
    while (true) {
      const page = await pageFrom(cursorId, 2);
      if (page.length === 0) break;
      collected.push(...page);
      const last = page.at(-1);
      if (!last || page.length < 2) break;
      cursorId = discoveryWatermark(
        baseOrder,
        last,
        "2026-11-30T00:00:00.000000Z",
      ).id;
    }
    expect(collected).toEqual(ids);

    // Uppercase UUID in cursor normalizes to canonical lowercase and continues cleanly.
    const secondId = ids[1];
    if (!secondId) throw new Error("Expected second id");
    const upperCursor = `${baseOrder.toString()}/${secondId.toUpperCase()}`;
    expect(await pageFrom(upperCursor, 10)).toEqual(ids.slice(2));

    // Malformed or non-UUID cursor replays safely from the beginning without cast errors.
    expect(
      await pageFrom(`${baseOrder.toString()}/malformed-non-uuid`, 10),
    ).toEqual(ids);
    expect(await pageFrom("unstructured-malformed-cursor", 10)).toEqual(ids);
  } finally {
    await db.delete(containers).where(inArray(containers.id, ids));
  }
});
