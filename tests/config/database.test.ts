import { afterEach, describe, expect, it, vi } from 'vitest';
import mongoose, { Schema } from 'mongoose';
import { Collection, Db, MongoClient } from 'mongodb';
import {
  APP_DATABASE_NAME,
  connectDatabase,
  databaseConnectOptions,
  readMongoUri,
} from '../../src/config/database';

// Test-only credentials. Nothing in this file contacts a MongoDB server: the
// driver's network handshake is stubbed, while Mongoose and the driver still
// parse the URI and select databases with their real code.
const PASSWORD = 'fake-database-password-value';
const uriWith = (pathAndQuery: string) =>
  `mongodb://app-user:${PASSWORD}@127.0.0.1:27017${pathAndQuery}`;

function stubNetworkHandshake() {
  vi.spyOn(MongoClient.prototype, 'connect').mockImplementation(async function (this: MongoClient) {
    return this;
  });
}

/** Connects through the real Mongoose and driver code without a server. */
async function connectWithoutServer(uri: string, options?: Parameters<typeof connectDatabase>[1]) {
  stubNetworkHandshake();
  await connectDatabase(uri, options);
  const connection = mongoose.connection;
  const clientOptions = connection.getClient().options;
  return {
    dataDatabase: connection.db!.databaseName,
    connectionName: connection.name,
    authSource: clientOptions.credentials?.source,
  };
}

/** What the driver alone derives from a URI (database and auth source). */
function driverDefaultsFor(uri: string) {
  const { options } = new MongoClient(uri);
  return { database: options.dbName, authSource: options.credentials?.source };
}

afterEach(async () => {
  for (const name of mongoose.modelNames()) mongoose.deleteModel(name);
  await mongoose.disconnect();
  vi.restoreAllMocks();
});

describe('application database configuration', () => {
  it('names cervitechdb as the application database', () => {
    expect(APP_DATABASE_NAME).toBe('cervitechdb');
  });

  it('gives the API exactly the connection options it used before (dbName only)', () => {
    expect(databaseConnectOptions()).toStrictEqual({ dbName: 'cervitechdb' });
    expect(databaseConnectOptions({ autoCreateCollectionsAndIndexes: true })).toStrictEqual({
      dbName: 'cervitechdb',
    });
  });

  it('disables automatic collection and index creation for inspection connections', () => {
    expect(databaseConnectOptions({ autoCreateCollectionsAndIndexes: false })).toStrictEqual({
      dbName: 'cervitechdb',
      autoCreate: false,
      autoIndex: false,
    });
  });

  it('connects the default Mongoose instance with those options', async () => {
    const connect = vi.spyOn(mongoose, 'connect').mockResolvedValue(mongoose);

    await connectDatabase('mongodb://db.internal:27017/cervitech');
    await connectDatabase('mongodb://db.internal:27017/cervitech', {
      autoCreateCollectionsAndIndexes: false,
    });

    expect(connect).toHaveBeenNthCalledWith(1, 'mongodb://db.internal:27017/cervitech', {
      dbName: 'cervitechdb',
    });
    expect(connect).toHaveBeenNthCalledWith(2, 'mongodb://db.internal:27017/cervitech', {
      dbName: 'cervitechdb',
      autoCreate: false,
      autoIndex: false,
    });
  });
});

describe('readMongoUri', () => {
  it('applies the startup validation and trims the value', () => {
    expect(readMongoUri({ MONGODB_URI: `  ${uriWith('/cervitech')}\n` })).toEqual({
      uri: uriWith('/cervitech'),
      error: null,
    });
  });

  it.each([
    ['unset', undefined],
    ['blank', '   '],
    ['not a MongoDB URI', `https://app-user:${PASSWORD}@db.internal`],
  ])('reports a %s value by name without echoing it', (_label, value) => {
    const result = readMongoUri({ MONGODB_URI: value });

    expect(result.uri).toBeNull();
    expect(result.error).toMatch(/^MONGODB_URI /);
    expect(result.error).not.toContain(PASSWORD);
    expect(result.error).not.toContain('db.internal');
  });
});

describe('database and authentication resolution through the real driver', () => {
  it.each([
    ['/cervitech?authSource=admin', 'documented example URI'],
    ['', 'URI without a database path'],
    ['/?authSource=admin', 'URI with authSource but no path'],
    ['/cervitech', 'URI whose path is also its authentication database'],
  ])('targets cervitechdb for %j (%s) and keeps the URI authentication database', async (pathAndQuery) => {
    const uri = uriWith(pathAndQuery);

    const resolved = await connectWithoutServer(uri);

    expect(resolved.dataDatabase).toBe('cervitechdb');
    expect(resolved.connectionName).toBe('cervitechdb');
    // Authentication is exactly what the URI alone gives the driver.
    expect(resolved.authSource).toBe(driverDefaultsFor(uri).authSource);
  });

  it('documents why dbName is required: the URI alone would select other databases', () => {
    expect(driverDefaultsFor(uriWith('/cervitech?authSource=admin'))).toEqual({
      database: 'cervitech',
      authSource: 'admin',
    });
    // No path: the driver falls back to "test" for data.
    expect(driverDefaultsFor(uriWith(''))).toEqual({ database: 'test', authSource: 'admin' });
    // No authSource: the path is also the authentication database.
    expect(driverDefaultsFor(uriWith('/cervitech'))).toEqual({
      database: 'cervitech',
      authSource: 'cervitech',
    });
  });

  it('never selects the driver default "test" database for a URI without a path', async () => {
    const resolved = await connectWithoutServer(uriWith(''));

    expect(resolved.dataDatabase).not.toBe('test');
    expect(resolved.dataDatabase).toBe('cervitechdb');
  });
});

describe('automatic collection and index creation', () => {
  function spyOnCreation() {
    return {
      createCollection: vi
        .spyOn(Db.prototype, 'createCollection')
        .mockResolvedValue({} as Collection),
      createIndex: vi.spyOn(Collection.prototype, 'createIndex').mockResolvedValue('probe_index'),
    };
  }

  // Scripts compile their models at import time, before they connect, so the
  // model is defined first here too.
  const defineProbeModel = () =>
    mongoose.model('ConnectionProbe', new Schema({ key: { type: String, unique: true } }));

  it('runs for the API connection (control: the spies detect creation)', async () => {
    const creation = spyOnCreation();
    const Probe = defineProbeModel();

    await connectWithoutServer(uriWith('/cervitech?authSource=admin'));
    await Probe.init();

    expect(creation.createCollection).toHaveBeenCalled();
    expect(creation.createIndex).toHaveBeenCalled();
  });

  it('is disabled for inspection connections, including models defined before connecting', async () => {
    const creation = spyOnCreation();
    const Probe = defineProbeModel();

    await connectWithoutServer(uriWith('/cervitech?authSource=admin'), {
      autoCreateCollectionsAndIndexes: false,
    });
    await Probe.init();

    expect(mongoose.connection.config).toMatchObject({ autoCreate: false, autoIndex: false });
    expect(creation.createCollection).not.toHaveBeenCalled();
    expect(creation.createIndex).not.toHaveBeenCalled();
  });
});
