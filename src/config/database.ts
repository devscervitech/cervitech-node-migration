// Database selection shared by the API and the operational scripts in scripts/.
//
// The application database is chosen with Mongoose's `dbName` option, never by
// the path in MONGODB_URI. The URI path still matters to the MongoDB driver:
// when the URI has no `authSource` parameter, the path is the database the
// credentials authenticate against (and with no path, the driver would select
// `test` for data). Passing `dbName` changes only where data is read and
// written, so authentication behaves exactly as the URI describes.

import mongoose, { type ConnectOptions } from 'mongoose';
import { resolveMongoUri } from './runtime';

/** The database every API instance and operational script reads and writes. */
export const APP_DATABASE_NAME = 'cervitechdb';

export interface DatabaseConnectOptions {
  /**
   * Whether Mongoose may create collections and build indexes for models on
   * this connection. Defaults to true, as the API requires. Set it to false for
   * read-only inspection (audits, dry runs) so that connecting cannot create
   * collections or indexes. It does not block explicit writes.
   */
  autoCreateCollectionsAndIndexes?: boolean;
}

export function databaseConnectOptions({
  autoCreateCollectionsAndIndexes = true,
}: DatabaseConnectOptions = {}): ConnectOptions {
  if (autoCreateCollectionsAndIndexes) return { dbName: APP_DATABASE_NAME };
  return { dbName: APP_DATABASE_NAME, autoCreate: false, autoIndex: false };
}

/** Connects the default Mongoose instance to the application database. */
export async function connectDatabase(
  uri: string,
  options?: DatabaseConnectOptions
): Promise<typeof mongoose> {
  return mongoose.connect(uri, databaseConnectOptions(options));
}

/**
 * Reads MONGODB_URI with the same validation as API startup, returning the
 * problem instead of throwing so command-line tools can add their own guidance.
 * The error message names the variable but never includes its value.
 */
export function readMongoUri(
  env: NodeJS.ProcessEnv = process.env
): { uri: string; error: null } | { uri: null; error: string } {
  try {
    return { uri: resolveMongoUri(env), error: null };
  } catch (error) {
    return { uri: null, error: error instanceof Error ? error.message : 'MONGODB_URI is invalid.' };
  }
}
