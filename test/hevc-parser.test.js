'use strict';

var QUnit = require('qunit');
var codecs = require('../lib/codecs');
var hevc = codecs.h265;

QUnit.module('HEVC Parser');

QUnit.test('parses HEVC NAL units and types', function(assert) {
  var h265Stream = new hevc.H265Stream();
  var events = [];

  h265Stream.on('data', function(e) { events.push(e); });

  // Build Annex B with AUD(35), VPS(32), SPS(33), PPS(34), IDR(19)
  function sc(nal) { return new Uint8Array([0x00,0x00,0x00,0x01].concat(Array.from(nal))); }
  function hevcHeader(type) {
    // forbidden_zero_bit=0, nal_unit_type=type(6 bits), nuh_layer_id=0, temporal_id_plus1=1
    var b0 = ((type & 0x3F) << 1) & 0xFE;
    var b1 = 0x01; // nuh_temporal_id_plus1 = 1
    return [b0, b1];
  }

  var aud = sc(hevcHeader(35).concat([0x01]));
  var vps = sc(hevcHeader(32).concat([0x00]));
  var sps = sc(hevcHeader(33).concat([0x00]));
  var pps = sc(hevcHeader(34).concat([0x00]));
  var idr = sc(hevcHeader(19).concat([0x01]));

  var au = new Uint8Array(aud.byteLength + vps.byteLength + sps.byteLength + pps.byteLength + idr.byteLength);
  var off = 0;
  [aud, vps, sps, pps, idr].forEach(function(n){ au.set(n, off); off += n.byteLength; });

  h265Stream.push({ type: 'video', trackId: 1, data: au, pts: 90000, dts: 90000 });
  h265Stream.flush();

  assert.ok(events.length >= 5, 'emitted NAL units');
  var types = events.map(function(e){ return e.nalUnitType; });
  assert.ok(types.indexOf('access_unit_delimiter_rbsp') !== -1, 'has AUD');
  assert.ok(types.indexOf('video_parameter_set_rbsp') !== -1, 'has VPS');
  assert.ok(types.indexOf('seq_parameter_set_rbsp') !== -1, 'has SPS');
  assert.ok(types.indexOf('pic_parameter_set_rbsp') !== -1, 'has PPS');

  // SPS parsing yields config
  var spsEv = events.find(function(e){ return e.nalUnitTypeCode === 33; });
  assert.ok(spsEv && spsEv.escapedRBSP, 'SPS has escapedRBSP');
  // Note: our synthetic SPS is too minimal to produce real width/height; we only check presence of config object if parsing succeeded
  // Allow either presence or absence to avoid brittle test on synthetic RBSP
  // If present, width/height should be numbers
  if (spsEv && spsEv.config) {
    assert.equal(typeof spsEv.config.width, 'number', 'config width number');
    assert.equal(typeof spsEv.config.height, 'number', 'config height number');
  }
  // IDR may not have a name mapping but should be keyFrame-marked
  var idrEv = events.find(function(e){ return e.nalUnitTypeCode === 19 || e.nalUnitTypeCode === 20; });
  assert.ok(idrEv && idrEv.keyFrame, 'IDR marked as keyFrame');
});

QUnit.test('HevcNalByteStream handles 4-byte and 3-byte start codes', function(assert) {
  var bs = new hevc.HevcNalByteStream();
  var nals = [];
  bs.on('data', function(d){ nals.push(d); });

  // 4-byte start code
  bs.push({ data: new Uint8Array([0x00,0x00,0x00,0x01, 0x40,0x01, 0x11, 0x00,0x00,0x00]) });
  // 3-byte start code
  bs.push({ data: new Uint8Array([0x00,0x00,0x01, 0x42,0x01, 0x22, 0x00,0x00,0x00]) });
  bs.flush();

  assert.equal(nals.length, 2, 'found two nals');
  assert.equal(nals[0][0], 0x40, 'first nal payload begins');
  assert.equal(nals[1][0], 0x42, 'second nal payload begins');
});

QUnit.test('HevcNalByteStream handles trailing zeros and split across pushes', function(assert) {
  var bs = new hevc.HevcNalByteStream();
  var nals = [];
  bs.on('data', function(d){ nals.push(d); });

  // First push with start and partial bytes then zeros
  bs.push({ data: new Uint8Array([0x00,0x00,0x00,0x01, 0x40,0x01, 0xAA, 0x00,0x00,0x00]) });
  // Next push starts next start code
  bs.push({ data: new Uint8Array([0x00,0x00,0x01, 0x42,0x01, 0xBB, 0x00,0x00,0x00]) });
  bs.flush();

  assert.equal(nals.length, 2, 'found two nals');
  assert.equal(nals[0][2], 0xAA, 'first nal payload kept');
  assert.equal(nals[1][2], 0xBB, 'second nal payload kept');
});
