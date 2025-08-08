'use strict';

var QUnit = require('qunit');
var mp4 = require('../lib/mp4');
var mp4Inspector = require('../lib/tools/mp4-inspector');

QUnit.module('MP4 - AnnexBTransmuxer');

var buildAnnexBAU = function (withAud) {
  // AUD
  var aud = new Uint8Array([0x00, 0x00, 0x00, 0x01, 0x09, 0x01]);
  // SPS
  var sps = new Uint8Array([0x00, 0x00, 0x00, 0x01, 0x67,
    0x27, 0x42, 0xe0, 0x0b,
    0xa9, 0x18, 0x60, 0x9d,
    0x87, 0x53, 0x06, 0x01,
    0x06, 0xb6, 0xc2, 0xb5,
    0xef, 0x7c, 0x04
  ]);
  // PPS (minimal)
  var pps = new Uint8Array([0x00, 0x00, 0x00, 0x01, 0x08, 0x01]);
  // IDR (minimal)
  var idr = new Uint8Array([0x00, 0x00, 0x00, 0x01, 0x05, 0x01]);

  var parts = [];
  if (withAud) { parts.push(aud); }
  parts.push(sps, pps, idr);

  var total = parts.reduce(function (sum, p) { return sum + p.byteLength; }, 0);
  var out = new Uint8Array(total);
  var offset = 0;
  parts.forEach(function (p) { out.set(p, offset); offset += p.byteLength; });
  return out;
};

QUnit.test('emits video segment and init from Annex B AU', function (assert) {
  var done = assert.async();
  var segments = [];
  var tm = new mp4.AnnexBTransmuxer();

  tm.on('data', function (segment) { segments.push(segment); });
  tm.on('done', function () {
    assert.equal(segments.length, 1, 'generated one segment');
    assert.equal(segments[0].type, 'video', 'segment type is video');
    assert.ok(segments[0].initSegment && segments[0].initSegment.byteLength > 0, 'has init segment');
    assert.ok(segments[0].data && segments[0].data.byteLength > 0, 'has media data');

    var initBoxes = mp4Inspector.inspect(segments[0].initSegment);
    assert.equal(initBoxes[0].type, 'ftyp', 'init has ftyp');
    assert.equal(initBoxes[1].type, 'moov', 'init has moov');

    // info should include video properties (width/height parsed from SPS)
    assert.ok(segments[0].info.width, 'width set');
    assert.ok(segments[0].info.height, 'height set');

    var boxes = mp4Inspector.inspect(segments[0].data);
    assert.equal(boxes[0].type, 'moof', 'media has moof');
    assert.equal(boxes[1].type, 'mdat', 'media has mdat');

    done();
  });

  var au = buildAnnexBAU(true); // already contains AUD
  tm.push({ data: au, pts: 90000, dts: 90000 });
  tm.flush();
});

QUnit.test('prepends AUD if missing at AU start', function (assert) {
  var done = assert.async();
  var segments = [];
  var tm = new mp4.AnnexBTransmuxer();

  tm.on('data', function (segment) { segments.push(segment); });
  tm.on('done', function () {
    assert.equal(segments.length, 1, 'generated one segment');
    var boxes = mp4Inspector.inspect(segments[0].data);

    // compute start of mdat payload: after first moof box (size) + 8 bytes header
    var offset = boxes[0].size + 8;
    var data = segments[0].data;

    // First NAL in first sample should be AUD (0x09)
    var firstNalType = data[offset + 4] & 0x1f; // skip 4-byte length
    assert.equal(firstNalType, 9, 'AUD NAL prepended');
    done();
  });

  var au = buildAnnexBAU(false); // no AUD
  tm.push({ data: au, pts: 90000, dts: 90000 });
  tm.flush();
});

QUnit.test('respects baseMediaDecodeTime and keepOriginalTimestamps', function (assert) {
  var done = assert.async();
  var segments = [];
  var base = 45000; // 0.5s in 90kHz
  var tm = new mp4.AnnexBTransmuxer({ baseMediaDecodeTime: base, keepOriginalTimestamps: false });

  tm.on('data', function (segment) { segments.push(segment); });
  tm.on('done', function () {
    var boxes = mp4Inspector.inspect(segments[0].data);
    var moof = boxes[0];
    var tfdt;
    if (moof && moof.type === 'moof') {
      var traf = moof.boxes.find(function (b) { return b.type === 'traf'; });
      if (traf) {
        tfdt = traf.boxes.find(function (b) { return b.type === 'tfdt'; });
      }
    }
    assert.ok(tfdt && tfdt.type === 'tfdt', 'has tfdt');
    assert.ok(tfdt.baseMediaDecodeTime >= base, 'baseMediaDecodeTime applied');
    done();
  });

  var au = buildAnnexBAU(true);
  // Choose PTS/DTS slightly after base
  tm.push({ data: au, pts: base + 1000, dts: base + 1000 });
  tm.flush();
});
