/**
 * Global logger. 
 * (C) 2015 TekMonks. All rights reserved.
 * License: See enclosed LICENSE file.
 */

const fs = require("fs");
const path = require("path");
const log_conf = require(CONSTANTS.LOGSCONF);
const utils = require(`${CONSTANTS.LIBDIR}/utils.js`);
const ffs = require(`${CONSTANTS.LIBDIR}/FastFileWriter.js`);
const db = require(`${CONSTANTS.LIBDIR}/db.js`);
const loggers = {};

/* logs DB, each log line is saved to it as a row, additional_info is JSON */
const DB_SCHEMA = ["CREATE TABLE IF NOT EXISTS logs(id integer primary key autoincrement, filename text, line integer, column integer, timestamp integer, level text, pid integer, message text, additional_info text)",
	"CREATE INDEX IF NOT EXISTS logs_timestamp ON logs(timestamp)"];
const DB_INSERT = "INSERT INTO logs(filename, line, column, timestamp, level, pid, message, additional_info) VALUES (?,?,?,?,?,?,?,?)";
const DB_PRAGMAS = ["PRAGMA journal_mode=WAL", "PRAGMA synchronous=OFF"];
const DB_DRIVERS_DIR = `${CONSTANTS.LIBDIR}/dbdrivers`;
const DEFAULT_LOG_FILE = name => `${CONSTANTS.LOGDIR}/${name}.ndjson`, DEFAULT_DB_FILE = name => `${CONSTANTS.DBDIR}/${name}.db`;

function initGlobalLoggerSync(logName) {
	/* create the logger */
	if (!fs.existsSync(CONSTANTS.LOGDIR)) {fs.mkdirSync(CONSTANTS.LOGDIR);}
	
	global.LOG = getNewLogger("server", {logfile: logName, dblog: log_conf.dblog});
	
	LOG.info("*************************************", true);
	LOG.info("*************************************", true);
	LOG.info("Logging subsystem initialized.", true);
}

function doService(jsonReq, servObject, _headers, _url, apiconf) {
	if ((!jsonReq) || (!jsonReq.level) || (!jsonReq.message)) {LOG.error(`Bad incoming remote log request ${JSON.stringify(jsonReq)}`); return CONSTANTS.FALSE_RESULT;}
	
	let logger; if (!apiconf.logpath) { LOG.error("Bad remote log config, need logpath, redirecting logs to main server log."); logger = LOG; } 
	else {
		const logpath = path.resolve(apiconf.logpath);
		logger = loggers[logpath] || getNewLogger(logpath, {logfile: logpath});
	}
	
	try { 
		logger[jsonReq.level](`[${utils.analyzeIPAddr(utils.getClientIP(servObject.req)).ip}] ${jsonReq.message}`); 
		return CONSTANTS.TRUE_RESULT;
	} catch (err) { 
		LOG.error(`Error in remote logging, incoming request is ${JSON.stringify(jsonReq)}, message is: ${jsonReq.message}, error is ${err}.`);
		return CONSTANTS.FALSE_RESULT;
	}
}

/* factory to get new logger instances, logfile defaults to <name>.ndjson in Monkshu's logs folder. If its dblog is true each line
   is saved to a DB too, dbfile defaults to <name>.db in Monkshu's db folder, each logger decides its own dblog */
function getNewLogger(name, {logfile = DEFAULT_LOG_FILE(name), dbfile = DEFAULT_DB_FILE(name), dblog} = {}) {
	if (loggers[name]) throw new Error(`A logger named ${name} already exists.`);
	const logger = new Logger(logfile, log_conf.max_log_mb*1024*1024, ffs.createFileWriter(logfile, log_conf.fileCloseTimeOut, "utf8"));	// 100 MB log max
	if (dblog) logger.logsDB = logger.initDB(dbfile);
	return loggers[name] = logger;
}

module.exports = {initGlobalLoggerSync, doService, getNewLogger};

Logger = function(path, maxsize, filewriter) {
	this.path = path;
	this.maxsize = maxsize;
	this.filewriter = filewriter;
	this._origLog = global.console.log;
	this._oldStdoutWrite = process.stdout.write;
	this._oldStderrWrite = process.stderr.write;
}

Logger.prototype.info = function(s, sync, additional_info) {this.writeFile("info", s, sync, additional_info);}

Logger.prototype.debug = function(s, sync, additional_info) {if (log_conf.debug) this.writeFile("debug", s, sync, additional_info);}

Logger.prototype.warn = function(s, sync, additional_info) {this.writeFile("warning", s && s.stack ? s.stack:s, sync, additional_info);}

Logger.prototype.error = function(s, sync, additional_info) {this.writeFile("error", s && s.stack ? s.stack:s, sync, additional_info);}

Logger.prototype.truncate = function(s) {return s && s.length > CONSTANTS.MAX_LOG ? s.substring(0, CONSTANTS.MAX_LOG) : s}

Logger.prototype.console = function(s) {
	s = typeof s == "string" ? s : JSON.stringify(s);
	this._origLog(s?s.trim():s);					// send to console or debug console, trimmed
	this._oldStdoutWrite.call(process.stdout, s);	// send to process' STDOUT
}

Logger.prototype.overrideConsole = function() {
	const parentLogObject = this;
	global.console.log = function() {
		parentLogObject.info(`[console] ${arguments[0]}`); 
	};
	global.console.error = function() {
		parentLogObject.error(`[stderr] ${arguments[0]}`); 
	};
	process.stdout.write = function() {
		parentLogObject.info(`[stdout] ${arguments[0]}`);
	}
	process.stderr.write = function() {
		parentLogObject.error(`[stderr] ${arguments[0]}`);
	}
	process.on("uncaughtException", function(err) {
		parentLogObject.error("UNCAUGHT EXCEPTION: "+ (err && err.stack ? err.stack : err), true);
		const currentStack = new Error().stack; parentLogObject.error(currentStack, true);
		parentLogObject.error("EXIT ON CRITICAL ERROR!!!", true);
		parentLogObject._oldStderrWrite.call(process.stderr, "EXIT ON CRITICAL ERROR!!! Check Logs.\n");
		process.exit(1);
	});
}

/* dbQuery is {sql, params}, if given, the rows of the logs DB are returned, else the log file contents, the latest maxsize bytes at most */
Logger.prototype.getLogContents = async function(callback, dbQuery) {
	if (dbQuery) {
		const logsDB = await this.logsDB;
		if (!logsDB) return callback("DB logging is not enabled", null);
		const rows = await logsDB.getQuery(dbQuery.sql, dbQuery.params);
		return rows ? callback(null, rows) : callback("Unable to query the logs DB", null);
	}

	let entries, file; try {
		file = await fs.promises.open(this.path); const size = (await file.stat()).size;
		const start = Math.max(0, size - this.maxsize), buffer = Buffer.alloc(size - start);
		await file.read(buffer, 0, buffer.length, start);
		const lines = buffer.toString().trim().split("\n"); if (start) lines.shift();
		entries = lines.map(line => JSON.parse(line));
	} catch (err) {return callback("Unable to read the log", null);} finally {await file?.close();}
	callback(null, entries);
}

Logger.prototype.initDB = async function(dbpath) {
	const logsDB = db.getDBDriver("sqlite", dbpath, DB_SCHEMA);
	try {await fs.promises.mkdir(path.dirname(dbpath), {recursive: true}); await logsDB.init(); for (const pragma of DB_PRAGMAS) await logsDB.runCmd(pragma); return logsDB;}
	catch (err) {LOG.error(`Logs DB init failed for ${dbpath}, DB logging is off, error is ${err}.`);}
}

Logger.prototype.writeFile = function(level, s, sync, additional_info) {
	const caller = _getCaller(), fileInfo = `${caller.filename}:${caller.line}:${caller.column}`;
	const msg = JSON.stringify({ts: utils.getDateTime(), level, file: fileInfo, pid: process.pid, message: s, additional_info})+"\n";
	const _errorHandler = err => {
		this._origLog("Logger error!\n"+err);
		this._origLog(msg);
		this._oldStderrWrite.call(process.stderr, "Logger error!\n"+err+"\n");
		this._oldStderrWrite.call(process.stderr, msg);
	}
	
	if (log_conf.console_everything && (!s.startsWith('[stdout]')) && (!s.startsWith('[stderr]')) && 
		(!s.startsWith('[console]'))) this.console(JSON.stringify(msg.trim())+"\n");

	if (sync === undefined) {
		if (log_conf.sync_log) this.filewriter.queuedWrite(msg, err => {if (err) _errorHandler(err)});
		else this.filewriter.writeFile(msg, err => {if (err) _errorHandler(err)});
	} else {
		try {fs.appendFileSync(this.path, msg);}
		catch (err) {_errorHandler(err)};
	}

	if (this.logsDB && !caller.filename.startsWith(DB_DRIVERS_DIR)) {
		const row = [caller.filename, caller.line, caller.column, Date.now(), level, process.pid, typeof s == "string" ? s : JSON.stringify(s), JSON.stringify(additional_info)];
		this.logsDB.then(logsDB => logsDB?.runCmd(DB_INSERT, row));
	}
}

Logger.prototype.flush = function(callback) {
	const timer = setInterval(_=>{if (!this.filewriter.areTherePendingWrites()) {clearInterval(timer); callback();}}, 100);
}

Logger.prototype.flushSync = function() {this.filewriter.flushSync();}

function _getCaller() {
	const e = new Error(); let callingFileLine;
	for (const stackLine of e.stack.toString().split("\n").slice(1)) 
		if (stackLine.indexOf(__filename) == -1) {callingFileLine = stackLine; break;}
	if (!callingFileLine) callingFileLine = e.stack.toString().split("\n")[2];
	const regex = /^.+\s[(]?(.*):(\d+):(\d+)[)]?$/;
	const match = regex.exec(callingFileLine);
	if (match) return {filename: match[1], line: match[2], column: match[3]}; 
	else return {filename: "unknown", line: -1, column: -1}
}