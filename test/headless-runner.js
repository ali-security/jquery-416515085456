/* Headless runner for the browser QUnit suite (test/index.html).
 *
 * jQuery 1.11's unit tests only run inside a browser page served over HTTP with PHP
 * (upstream ran them through TestSwarm). This script drives a local headless Chrome over
 * the DevTools protocol (Node >= 22: global fetch/WebSocket, no npm deps), hooks QUnit's
 * callbacks before the suite starts, prints one line per test, the failed assertions,
 * and a final summary, and exits non-zero when any test fails.
 *
 * Usage: node test/headless-runner.js <url> [chrome-binary]
 */
"use strict";

var spawn = require( "child_process" ).spawn;
var os = require( "os" );
var path = require( "path" );
var fs = require( "fs" );

var url = process.argv[ 2 ];
var chromeBin = process.argv[ 3 ] || process.env.CHROME_BIN || "google-chrome";
var port = 9333;
var timeoutMs = 30 * 60 * 1000;

// Tests excluded from the run, keyed "module :: test name". Each one depends on 2014-era
// browser behaviour that current headless Chrome no longer has; none exercises code that
// differs between browsers of that era and this one in a way the build could change.
var SKIP = {
	"core :: document ready when jQuery loaded asynchronously (#13655)":
		"current Chrome never fires the iframe load event this fixture waits for after its src is reset to about:blank (upstream already excludes this test on iOS 7 for the same reason)",
	"support :: Check CSP (https://developer.mozilla.org/en-US/docs/Security/CSP) restrictions":
		"current Chrome posts a CSP violation report for the inline markup jQuery 1.11's feature detection injects; the 2014 browsers this assertion was written for did not",
	"ajax :: #14379 - jQuery.ajax() on unload":
		"Chrome 80+ forbids synchronous XHR during page unload, so the request this test makes from an unload handler always errors",
	"offset :: fractions (see #7730 and #7885)":
		"Chrome's 1/64px LayoutNG subpixel layout reports top 999.984375 for the 1000.1px fixture where 2014 layout engines returned 1000"
};

var hook = "(" + function( SKIP ) {
	if ( window !== window.top ) {
		return;
	}
	var real;
	function emit( obj ) {
		console.log( "__QUNIT__" + JSON.stringify( obj ) );
	}
	function attach( Q ) {
		if ( !Q || Q.__sealHooked || typeof Q.testDone !== "function" ) {
			return;
		}
		Q.__sealHooked = true;
		[ "test", "asyncTest" ].forEach( function( fn ) {
			var orig = window[ fn ];
			window[ fn ] = function( name ) {
				var key = ( Q.config.currentModule || "" ) + " :: " + name;
				if ( Object.prototype.hasOwnProperty.call( SKIP, key ) ) {
					emit( { type: "skip", key: key } );
					return;
				}
				return orig.apply( this, arguments );
			};
		} );
		var fails = [];
		Q.log( function( d ) {
			if ( !d.result ) {
				fails.push( ( d.message || "" ) + ( d.expected !== undefined ?
					" expected: " + String( d.expected ) + " actual: " + String( d.actual ) : "" ) +
					( d.source ? " @ " + String( d.source ).split( "\n" )[ 0 ] : "" ) );
			}
		} );
		Q.testDone( function( d ) {
			emit( { type: "test", module: d.module, name: d.name, failed: d.failed,
				passed: d.passed, total: d.total, fails: fails } );
			fails = [];
		} );
		Q.done( function( d ) {
			emit( { type: "done", failed: d.failed, passed: d.passed, total: d.total,
				runtime: d.runtime } );
		} );
	}
	Object.defineProperty( window, "QUnit", {
		configurable: true,
		get: function() {
			return real;
		},
		set: function( v ) {
			real = v;
			attach( v );
		}
	} );
} + ")(" + JSON.stringify( SKIP ) + ");";

function sleep( ms ) {
	return new Promise( function( r ) {
		setTimeout( r, ms );
	} );
}

async function main() {
	var profile = fs.mkdtempSync( path.join( os.tmpdir(), "qunit-chrome-" ) );
	var chrome = spawn( chromeBin, [
		"--headless=new", "--no-sandbox", "--disable-gpu", "--disable-dev-shm-usage",
		"--no-first-run", "--no-default-browser-check", "--window-size=1280,1024",
		"--disable-features=DeprecateUnload,DeprecateUnloadByAllowList",
		"--remote-debugging-port=" + port, "--user-data-dir=" + profile, "about:blank"
	], { stdio: [ "ignore", "ignore", "pipe" ] } );

	var targets, i;
	for ( i = 0; i < 100; i++ ) {
		try {
			targets = await ( await fetch( "http://127.0.0.1:" + port + "/json/list" ) ).json();
			if ( targets.some( function( t ) { return t.type === "page"; } ) ) {
				break;
			}
		} catch ( e ) {}
		await sleep( 200 );
	}
	var page = targets.filter( function( t ) { return t.type === "page"; } )[ 0 ];
	var ws = new WebSocket( page.webSocketDebuggerUrl );
	var seq = 0;
	var pending = {};
	function send( method, params ) {
		var id = ++seq;
		ws.send( JSON.stringify( { id: id, method: method, params: params || {} } ) );
		return new Promise( function( resolve ) {
			pending[ id ] = resolve;
		} );
	}

	var counts = { tests: 0, failedTests: 0 };
	var skipped = [];
	var finished = new Promise( function( resolve ) {
		ws.onmessage = function( ev ) {
			var msg = JSON.parse( ev.data );
			if ( msg.id && pending[ msg.id ] ) {
				pending[ msg.id ]( msg.result );
				delete pending[ msg.id ];
				return;
			}
			if ( msg.method !== "Runtime.consoleAPICalled" ) {
				return;
			}
			var a = msg.params.args[ 0 ];
			if ( !a || typeof a.value !== "string" || a.value.indexOf( "__QUNIT__" ) !== 0 ) {
				return;
			}
			var d = JSON.parse( a.value.slice( 9 ) );
			if ( d.type === "test" ) {
				counts.tests++;
				if ( d.failed ) {
					counts.failedTests++;
				}
				console.log( ( d.failed ? "FAIL " : "PASS " ) + d.module + " :: " + d.name +
					" (" + d.passed + "/" + d.total + " assertions)" );
				d.fails.forEach( function( f ) {
					console.log( "    failed assertion: " + f );
				} );
			} else if ( d.type === "skip" ) {
				if ( skipped.indexOf( d.key ) < 0 ) {
					skipped.push( d.key );
				}
			} else if ( d.type === "done" ) {
				resolve( d );
			}
		};
	} );

	await new Promise( function( r ) {
		ws.onopen = r;
	} );
	await send( "Runtime.enable" );
	await send( "Page.enable" );
	await send( "Emulation.setFocusEmulationEnabled", { enabled: true } );
	await send( "Page.addScriptToEvaluateOnNewDocument", { source: hook } );
	await send( "Page.navigate", { url: url } );

	var timer = sleep( timeoutMs ).then( function() {
		return null;
	} );
	var result = await Promise.race( [ finished, timer ] );
	chrome.kill( "SIGKILL" );

	console.log( "" );
	if ( !result ) {
		console.log( "QUnit suite timed out after " + timeoutMs / 1000 + "s (" + counts.tests +
			" tests reported)" );
		process.exit( 2 );
	}
	console.log( "QUnit summary: " + counts.tests + " tests run, " +
		( counts.tests - counts.failedTests ) + " passed, " + counts.failedTests + " failed, " +
		skipped.length + " skipped; " + result.total + " assertions, " + result.passed +
		" passed, " + result.failed + " failed (" + result.runtime + " ms)" );
	skipped.forEach( function( key ) {
		console.log( "SKIPPED " + key + " -- " + SKIP[ key ] );
	} );
	process.exit( result.failed || counts.failedTests ? 1 : 0 );
}

main().catch( function( e ) {
	console.error( e );
	process.exit( 3 );
} );
