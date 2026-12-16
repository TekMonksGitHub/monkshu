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

const DB_SCHEMA = ["CREATE TABLE IF NOT EXISTS audit(id integer primary key autoincrement, ts text, level text, file text, pid integer, message text, additional_info text)",
	"CREATE INDEX IF NOT EXISTS audit_ts ON audit(ts)"];
const DB_INSERT = "INSERT INTO audit(ts, level, file, pid, message, additional_info) SELECT value->>'$.ts', value->>'$.level', value->>'$.file', value->>'$.pid', value->>'$.message', value->'$.additional_info' FROM json_each(?)";

function initGlobalLoggerSync(logName) {
	/* create the logger */
	if (!fs.existsSync(CONSTANTS.LOGDIR)) {fs.mkdirSync(CONSTANTS.LOGDIR);}
	const filewriter = ffs.createFileWriter(logName,log_conf.fileCloseTimeOut,"utf8");
	
	global.LOG = new Logger(logName, log_conf.max_log_mb*1024*1024, filewriter);	// 100 MB log max
	
	LOG.info("*************************************", true);
	LOG.info("*************************************", true);
	LOG.info("Logging subsystem initialized.", true);
}

function doService(jsonReq, servObject, _headers, _url, apiconf) {
	if ((!jsonReq) || (!jsonReq.level) || (!jsonReq.message)) {LOG.error(`Bad incoming remote log request ${JSON.stringify(jsonReq)}`); return CONSTANTS.FALSE_RESULT;}
	
	let logger; if (!apiconf.logpath) { LOG.error("Bad remote log config, need logpath, redirecting logs to main server log."); logger = LOG; } 
	else {
		const logpath = path.resolve(apiconf.logpath);
		if (!loggers[logpath]) loggers[logpath] = new Logger(logpath, log_conf.max_log_mb*1024*1024, 
			ffs.createFileWriter(logpath, log_conf.fileCloseTimeOut, "utf8"));
		logger = loggers[logpath];
	}
	
	try { 
		logger[jsonReq.level](`[${utils.analyzeIPAddr(utils.getClientIP(servObject.req)).ip}] ${jsonReq.message}`); 
		return CONSTANTS.TRUE_RESULT;
	} catch (err) { 
		LOG.error(`Error in remote logging, incoming request is ${JSON.stringify(jsonReq)}, message is: ${jsonReq.message}, error is ${err}.`);
		return CONSTANTS.FALSE_RESULT;
	}
}

module.exports = {initGlobalLoggerSync, doService, getLogger};

Logger = function(path, maxsize, filewriter) {
	this.path = path;
	this.maxsize = maxsize;
	this.filewriter = filewriter;
	this.ndjsonLog = log_conf.log_outputs?.ndjsonlog === true;
	this._origLog = global.console.log;
	this._oldStdoutWrite = process.stdout.write;
	this._oldStderrWrite = process.stderr.write;
}

Logger.prototype.info = function(s, sync) {this.writeFile("info", s, sync);}

Logger.prototype.debug = function(s, sync) {if (log_conf.debug) this.writeFile("debug", s, sync);}

Logger.prototype.warn = function(s, sync) {this.writeFile("warning", s && s.stack ? s.stack:s, sync);}

Logger.prototype.error = function(s, sync) {this.writeFile("error", s && s.stack ? s.stack:s, sync);}

Logger.prototype.audit = function(message, additional_info) {this.writeFile("audit", message, undefined, additional_info);}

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

Logger.prototype.getLogContents = function(callback) {
	fs.readFile(this.path, "utf8", function(err, data){
		if (err) callback("Unable to read the log",null);
		else {const entries = []; for (const entry of data.trim().split("\n")) entries.push(JSON.parse(entry)); callback(null, entries);}
	});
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

	if (this.ndjsonLog) {
		if (sync === undefined) {
			if (log_conf.sync_log) this.filewriter.queuedWrite(msg, err => {if (err) _errorHandler(err)});
			else this.filewriter.writeFile(msg, err => {if (err) _errorHandler(err)});
		} else {
			try {fs.appendFileSync(this.path, msg);}
			catch (err) {_errorHandler(err)};
		}
	}

	if (this.dbLog) {
		this.pendingDBLogs.push(msg);
		this.saveTimer = this.saveTimer || setTimeout(_ => this.saveToDB(), log_conf.log_outputs.flush_ms);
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

/* log_file and db_file are a name or a full path, default <name>.ndjson in Monkshu's logs folder and <name>.db in its db folder
   ndjson runs if ndjsonlog is true in log.json, the DB if dblog is true, use logger.audit(message, additional_info), read it with logger.query(sql, params) */
function getLogger(name, {log_file = `${name}.ndjson`, db_file = `${name}.db`} = {}) {
	if (loggers[name]) return loggers[name];

	const logFile = path.resolve(CONSTANTS.LOGDIR, log_file);
	const filewriter = ffs.createFileWriter(logFile, log_conf.fileCloseTimeOut, "utf8");
	const logger = loggers[name] = new Logger(logFile, log_conf.max_log_mb*1024*1024, filewriter);

	if (log_conf.log_outputs?.dblog === true) {
		logger.dbLog = true;
		logger.pendingDBLogs = [];
		logger.logsDB = db.getDBDriver("sqlite", path.resolve(CONSTANTS.DBDIR, db_file), DB_SCHEMA);
		logger.dbReady = logger.initLogsDB();
	}
	return logger;
}

Logger.prototype.initLogsDB = async function() {
	try {
		await this.logsDB.init();	// creates the DB with the fixed schema if it does not exist
		await this.logsDB.runCmd("PRAGMA journal_mode=WAL");
		await this.logsDB.runCmd("PRAGMA synchronous=NORMAL");
	} catch (err) {this.dbLog = false;}
}

Logger.prototype.saveToDB = async function() {
	await this.dbReady;
	this.dbLog = !!await this.logsDB.runCmd(DB_INSERT, [`[${this.pendingDBLogs.splice(0)}]`]);
	this.saveTimer = this.pendingDBLogs.length && this.dbLog ?setTimeout(_ => this.saveToDB(),log_conf.log_outputs.flush_ms) : null;
}

Logger.prototype.query = async function(sql, params) {await this.dbReady; return this.logsDB.getQuery(sql, params);}