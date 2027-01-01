import { nowTimestamp, urlHash, type Clock } from '@public-workforce/core';
import type { SuppliedFileKind, Uuid } from '@public-workforce/shared-types';
import { runAtomically, type SqlClient } from '../client.js';
import { IngestionRepository } from './ingestion.js';

export interface SuppliedFile {
  id: Uuid;
  kind: SuppliedFileKind;
  artifactId: string;
  sha256: string;
  /** Calendar date, `YYYY-MM-DD`. Set for a contact file only. */
  verifiedOn: string | null;
  rowCounts: Record<string, unknown>;
  recordedAt: string;
  completedAt: string | null;
  sourceDocumentId: Uuid;
  sourceDocumentVersionId: Uuid;
}

export interface RecordSuppliedFileInput {
  kind: SuppliedFileKind;
  artifactId: string;
  sha256: string;
  verifiedOn: string | null;
  operatorNote: string | null;
  recordedBy: string;
  contentType: string;
  /** Where the original is kept in private storage. Null when not stated. */
  storageKey: string | null;
}

/** One source document and one version per file somebody handed over. */
export class SuppliedFileRepository {
  constructor(
    private readonly client: SqlClient,
    private readonly clock: Clock = () => new Date(),
  ) {}

  async find(artifactId: string): Promise<SuppliedFile | null> {
    const result = await this.client.query<Record<string, unknown>>(
      `select id, kind, artifact_id, sha256, verified_on::text as verified_on, row_counts,
              recorded_at, completed_at, source_document_id, source_document_version_id
       from supplied_files where artifact_id = $1`,
      [artifactId],
    );
    const row = result.rows[0];
    if (row === undefined) return null;
    const completedAt = row['completed_at'] as string | Date | null;
    return {
      id: row['id'] as Uuid,
      kind: row['kind'] as SuppliedFileKind,
      artifactId: row['artifact_id'] as string,
      sha256: row['sha256'] as string,
      verifiedOn: row['verified_on'] as string | null,
      rowCounts: row['row_counts'] as Record<string, unknown>,
      recordedAt: new Date(row['recorded_at'] as string | Date).toISOString(),
      completedAt: completedAt === null ? null : new Date(completedAt).toISOString(),
      sourceDocumentId: row['source_document_id'] as Uuid,
      sourceDocumentVersionId: row['source_document_version_id'] as Uuid,
    };
  }

  /**
   * The file an artifact id names, or null when it is new.
   *
   * Throws when the id is already taken by other bytes or another date. An id
   * that could mean two files would leave every row citing it unexplained.
   */
  async assertSameFile(
    input: Pick<RecordSuppliedFileInput, 'kind' | 'artifactId' | 'sha256' | 'verifiedOn'>,
  ): Promise<SuppliedFile | null> {
    const existing = await this.find(input.artifactId);
    if (existing === null) return null;
    if (existing.kind !== input.kind)
      throw new Error(`artifact id "${input.artifactId}" already names a ${existing.kind}`);
    if (existing.sha256 !== input.sha256)
      throw new Error(
        `artifact id "${input.artifactId}" already names a file with different contents; give this file its own id`,
      );
    if (existing.verifiedOn !== input.verifiedOn)
      throw new Error(
        `artifact id "${input.artifactId}" was recorded as verified on ${existing.verifiedOn ?? 'no date'}, not ${input.verifiedOn ?? 'no date'}`,
      );
    return existing;
  }

  async record(input: RecordSuppliedFileInput): Promise<SuppliedFile> {
    return runAtomically(this.client, async (tx) => {
      await tx.query('select pg_advisory_xact_lock(hashtextextended($1, 0))', [
        `supplied-file:${input.artifactId}`,
      ]);
      const scoped = new SuppliedFileRepository(tx, this.clock);
      const existing = await scoped.assertSameFile(input);
      if (existing !== null) return existing;
      const url = `urn:public-workforce:supplied-file:${input.kind}:${encodeURIComponent(input.artifactId)}`;
      const source = await new IngestionRepository(tx).recordSourceDocument({
        url,
        urlCanonical: url,
        urlHash: urlHash(url),
        domain: 'local.file-import',
        sourceTypeCode: 'other',
        httpStatus: null,
        contentHash: input.sha256,
        contentType: input.contentType,
        storageKey: input.storageKey,
        robotsAllowed: null,
        robotsPolicyNote: 'Supplied by an operator. Nothing was fetched.',
        crawlRunId: null,
        retrievedAt: nowTimestamp(this.clock),
      });
      await tx.query(
        `insert into supplied_files (
           kind, artifact_id, sha256, verified_on, operator_note, recorded_by,
           source_document_id, source_document_version_id, recorded_at
         ) values ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
        [
          input.kind,
          input.artifactId,
          input.sha256,
          input.verifiedOn,
          input.operatorNote,
          input.recordedBy,
          source.documentId,
          source.versionId,
          nowTimestamp(this.clock),
        ],
      );
      const recorded = await scoped.find(input.artifactId);
      if (recorded === null) throw new Error('supplied_files: insert returned no row');
      return recorded;
    });
  }

  /** Counts belong to the run that finished first. A repeat changes nothing. */
  async complete(id: Uuid, rowCounts: Record<string, unknown>): Promise<void> {
    await this.client.query(
      `update supplied_files set row_counts = $2, completed_at = $3
       where id = $1 and completed_at is null`,
      [id, JSON.stringify(rowCounts), nowTimestamp(this.clock)],
    );
  }
}
