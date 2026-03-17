import bodyParser from 'body-parser';
import cors from 'cors';
import express from 'express';
import mssql from 'mssql';
import { v4 as uuidv4 } from 'uuid';

const app = express();
app.use(cors());
app.use(bodyParser.json());

const config = {
  // Default to the provided development MS SQL instance (override with env vars as needed)
  user: process.env.MSSQL_USER || 'facultyschedule',
  password: process.env.MSSQL_PASSWORD || 'Wise@3908',
  server: process.env.MSSQL_SERVER || '103.207.1.87',
  database: process.env.MSSQL_DATABASE || 'facultyschedule',
  port: process.env.MSSQL_PORT ? parseInt(process.env.MSSQL_PORT, 10) : 1433,
  options: {
    encrypt: false, // change to true if using Azure SQL
    trustServerCertificate: true,
  },
  pool: { max: 10, min: 0, idleTimeoutMillis: 30000 },
};

// Ensure connection pool and create table on startup
let pool;
async function initDatabase() {
  try {
    pool = await mssql.connect(config);
    console.log('✅ Connected to MSSQL');

    // Create required tables if they don't exist (safe no-op if already present)
    const createDriverCheckinsSql =
      'IF NOT EXISTS (SELECT 1 FROM sys.objects WHERE object_id = OBJECT_ID(' +
      "'dbo.DriverCheckins'" +
      ') AND type = ' +
      "'U'" +
      ') BEGIN CREATE TABLE dbo.DriverCheckins (Id UNIQUEIDENTIFIER NOT NULL PRIMARY KEY, DriverName NVARCHAR(100) NOT NULL, BusNumber NVARCHAR(20) NOT NULL, Registration NVARCHAR(50) NULL, Latitude DECIMAL(9,6) NULL, Longitude DECIMAL(9,6) NULL, AccuracyMeters INT NULL, CheckinTime DATETIMEOFFSET NULL, CreatedAt DATETIMEOFFSET NOT NULL DEFAULT SYSDATETIMEOFFSET()); END;';

    const createLocationHistorySql =
      'IF NOT EXISTS (SELECT 1 FROM sys.objects WHERE object_id = OBJECT_ID(' +
      "'dbo.CW_LocationHistory'" +
      ') AND type = ' +
      "'U'" +
      ') BEGIN CREATE TABLE dbo.CW_LocationHistory (Id UNIQUEIDENTIFIER NOT NULL PRIMARY KEY, BusNumber NVARCHAR(20) NOT NULL, DriverName NVARCHAR(100) NULL, Latitude DECIMAL(9,6) NOT NULL, Longitude DECIMAL(9,6) NOT NULL, AccuracyMeters INT NULL, FixTime DATETIMEOFFSET NOT NULL DEFAULT SYSDATETIMEOFFSET()); CREATE INDEX IX_CW_LocationHistory_BusTime ON dbo.CW_LocationHistory (BusNumber, FixTime DESC); END;';

    const createBusLocationSql =
      'IF NOT EXISTS (SELECT 1 FROM sys.objects WHERE object_id = OBJECT_ID(' +
      "'dbo.CW_BusLocation'" +
      ') AND type = ' +
      "'U'" +
      ') BEGIN CREATE TABLE dbo.CW_BusLocation (BusNumber NVARCHAR(20) NOT NULL PRIMARY KEY, Latitude DECIMAL(9,6) NOT NULL, Longitude DECIMAL(9,6) NOT NULL, AccuracyMeters INT NULL, UpdatedAt DATETIMEOFFSET NOT NULL DEFAULT SYSDATETIMEOFFSET()); END;';

    await pool.request().query(createDriverCheckinsSql);
    await pool.request().query(createLocationHistorySql);
    await pool.request().query(createBusLocationSql);
    console.log('✅ Database initialized');
  } catch (err) {
    console.error('❌ MSSQL connection or table creation error:', err);
    // Retry in 5 seconds
    setTimeout(initDatabase, 5000);
  }
}

initDatabase();

// API to accept driver check-in
app.post('/api/checkin', async (req, res) => {
  const payload = req.body;
  if (!payload) return res.status(400).json({ error: 'Missing payload' });

  const {
    driverName = 'Sivabalan',
    busNumber = '21',
    registration = 'TN55',
    location = {},
    timestamp = new Date().toISOString(),
  } = payload;

  const lat = Number(location.lat || 0);
  const lng = Number(location.lng || 0);
  const accuracy = location.accuracy != null ? Number(location.accuracy) : null;

  try {
    if (!pool) pool = await mssql.connect(config);
    const request = pool.request();
    request.input('id', mssql.UniqueIdentifier, uuidv4());
    request.input('driverName', mssql.NVarChar(100), driverName);
    request.input('busNumber', mssql.NVarChar(20), busNumber);
    request.input('registration', mssql.NVarChar(50), registration);
    request.input('latitude', mssql.Decimal(9,6), lat);
    request.input('longitude', mssql.Decimal(9,6), lng);
    request.input('accuracy', mssql.Int, accuracy);
    request.input('checkinTime', mssql.DateTimeOffset, timestamp);
    request.input('createdAt', mssql.DateTimeOffset, new Date().toISOString());

    const insertSql = 'INSERT INTO dbo.DriverCheckins (Id, DriverName, BusNumber, Registration, Latitude, Longitude, AccuracyMeters, CheckinTime, CreatedAt) VALUES (@id, @driverName, @busNumber, @registration, @latitude, @longitude, @accuracy, @checkinTime, @createdAt)';

    await request.query(insertSql);

    return res.json({ ok: true, message: '✅ Check-in stored' });
  } catch (err) {
    console.error('Insert error:', err);
    return res.status(500).json({ error: 'Insert failed', details: String(err) });
  }
});

// Driver live GPS update (write every ~3 seconds from driver app)
app.post('/api/location', async (req, res) => {
  const payload = req.body;
  if (!payload) return res.status(400).json({ error: 'Missing payload' });

  const {
    busNumber,
    location = {},
    timestamp = null,
    speed = null,
    heading = null,
    tripId = null,
  } = payload;

  if (!busNumber) return res.status(400).json({ error: 'Missing busNumber' });

  const lat = Number(location.lat);
  const lng = Number(location.lng);
  const fixTime = timestamp ? new Date(timestamp).toISOString() : new Date().toISOString();
  const busNoInt = Number(busNumber);
  const speedNum = speed != null ? Number(speed) : (location.speed != null ? Number(location.speed) : null);
  const headingNum = heading != null ? Number(heading) : (location.heading != null ? Number(location.heading) : null);

  if (!Number.isFinite(lat) || !Number.isFinite(lng)) {
    return res.status(400).json({ error: 'Invalid lat/lng' });
  }

  try {
    if (!pool) pool = await mssql.connect(config);
    const id = uuidv4();

    // 1) Append to history
    const historyReq = pool.request();
    historyReq.input('id', mssql.UniqueIdentifier, id);
    historyReq.input('busNumber', mssql.NVarChar(20), String(busNumber));
    historyReq.input('latitude', mssql.Decimal(9, 6), lat);
    historyReq.input('longitude', mssql.Decimal(9, 6), lng);
    historyReq.input('recordedAt', mssql.DateTimeOffset, fixTime);
    historyReq.input('speed', mssql.Decimal(10, 3), Number.isFinite(speedNum) ? speedNum : null);
    historyReq.input('heading', mssql.Decimal(10, 3), Number.isFinite(headingNum) ? headingNum : null);
    historyReq.input('tripId', mssql.UniqueIdentifier, tripId || null);

    await historyReq.query(
      'INSERT INTO dbo.CW_LocationHistory (Id, BusNumber, Latitude, Longitude, RecordedAt, Speed, Heading, TripId) VALUES (@id, @busNumber, @latitude, @longitude, @recordedAt, @speed, @heading, @tripId)'
    );

    // 2) Maintain latest table (fast reads)
    const latestReq = pool.request();
    latestReq.input('busNo', mssql.Int, Number.isFinite(busNoInt) ? busNoInt : null);
    latestReq.input('latitude', mssql.Float, lat);
    latestReq.input('longitude', mssql.Float, lng);
    latestReq.input('speed', mssql.Float, Number.isFinite(speedNum) ? speedNum : null);
    latestReq.input('updatedAt', mssql.DateTime, new Date(fixTime));

    if (Number.isFinite(busNoInt)) {
      await latestReq.query(
        'MERGE dbo.CW_BusLocation AS target ' +
          'USING (SELECT @busNo AS BusNo, @latitude AS Latitude, @longitude AS Longitude, @speed AS Speed, @updatedAt AS UpdatedAt) AS src ' +
          'ON target.BusNo = src.BusNo ' +
          "WHEN MATCHED THEN UPDATE SET Latitude = src.Latitude, Longitude = src.Longitude, Speed = src.Speed, IsOnline = 1, UpdatedAt = src.UpdatedAt " +
          'WHEN NOT MATCHED THEN INSERT (BusNo, Latitude, Longitude, Speed, IsOnline, UpdatedAt) VALUES (src.BusNo, src.Latitude, src.Longitude, src.Speed, 1, src.UpdatedAt);'
      );
    }

    return res.json({ ok: true });
  } catch (err) {
    console.error('Location insert error:', err);
    return res.status(500).json({ error: 'Location insert failed', details: String(err) });
  }
});

// Student live GPS read (latest location for a bus from MSSQL)
app.get('/api/location/latest/:busNumber', async (req, res) => {
  const { busNumber } = req.params;
  try {
    if (!pool) pool = await mssql.connect(config);
    const request = pool.request();
    request.input('busNumber', mssql.NVarChar(20), String(busNumber));
    request.input('busNo', mssql.Int, Number(busNumber));

    // Prefer CW_BusLocation (fast), fallback to history
    const latest = await request.query(
      'SELECT TOP 1 BusNo, Latitude, Longitude, Speed, UpdatedAt AS FixTime FROM dbo.CW_BusLocation WHERE BusNo = @busNo'
    );

    if (latest.recordset?.length) return res.json({ ok: true, ...latest.recordset[0] });

    const fromHistory = await request.query(
      'SELECT TOP 1 BusNumber, Latitude, Longitude, Speed, Heading, RecordedAt AS FixTime FROM dbo.CW_LocationHistory WHERE BusNumber = @busNumber ORDER BY RecordedAt DESC'
    );

    if (!fromHistory.recordset?.length) return res.json({ ok: true, BusNumber: busNumber, Latitude: null, Longitude: null, FixTime: null });

    return res.json({ ok: true, ...fromHistory.recordset[0] });
  } catch (err) {
    console.error('Get latest location error:', err);
    return res.status(500).json({ error: 'Failed to fetch latest location', details: String(err) });
  }
});

// Debug: inspect MSSQL schema for location tables
app.get('/api/schema/location', async (_req, res) => {
  try {
    if (!pool) pool = await mssql.connect(config);
    const result = await pool
      .request()
      .query(
        "SELECT TABLE_NAME, COLUMN_NAME, DATA_TYPE FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_NAME IN ('CW_BusLocation','CW_LocationHistory') ORDER BY TABLE_NAME, COLUMN_NAME"
      );
    return res.json({ ok: true, columns: result.recordset });
  } catch (err) {
    console.error('Schema query error:', err);
    return res.status(500).json({ error: 'Schema query failed', details: String(err) });
  }
});

// API to get all drivers
app.get('/api/drivers', async (req, res) => {
  try {
    if (!pool) pool = await mssql.connect(config);
    const result = await pool.request().query('SELECT * FROM CW_Drivers');
    res.json(result.recordset);
  } catch (err) {
    console.error('Get drivers error:', err);
    res.status(500).json({ error: 'Failed to fetch drivers', details: String(err) });
  }
});

// API to update a driver
app.put('/api/drivers/:id', async (req, res) => {
  const { id } = req.params;
  const { DriverName, BusNumber, Registration } = req.body;
  try {
    if (!pool) pool = await mssql.connect(config);
    const request = pool.request();
    request.input('id', mssql.Int, id);
    request.input('driverName', mssql.NVarChar(100), DriverName);
    request.input('busNumber', mssql.NVarChar(20), BusNumber);
    request.input('registration', mssql.NVarChar(50), Registration);
    await request.query('UPDATE CW_Drivers SET DriverName = @driverName, BusNumber = @busNumber, Registration = @registration WHERE Id = @id');
    res.json({ ok: true, message: 'Driver updated successfully' });
  } catch (err) {
    console.error('Update driver error:', err);
    res.status(500).json({ error: 'Failed to update driver', details: String(err) });
  }
});

const port = process.env.PORT || 4000;
app.listen(port, () => console.log(`Server listening on port ${port}`));
