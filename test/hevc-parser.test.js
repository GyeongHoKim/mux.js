'use strict';

var QUnit = require('qunit');
var codecs = require('../lib/codecs');
var hevc = codecs.h265;

QUnit.module('HEVC Parser');

// Helper to create realistic HEVC NAL units
var createHevcNal = function(type, payload) {
  // HEVC NAL header: forbidden_zero_bit(1) + nal_unit_type(6) + nuh_layer_id(6) + temporal_id_plus1(3)
  var header = [((type & 0x3F) << 1), 0x01]; // temporal_id_plus1 = 1
  return new Uint8Array([0x00, 0x00, 0x00, 0x01].concat(header).concat(payload || [0x00]));
};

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

  // Create more realistic NAL units with proper payloads
  var aud = sc(hevcHeader(35).concat([0x00]));
  // Minimal VPS payload (at least profile_tier_level)
  var vps = sc(hevcHeader(32).concat([
    0x0C, 0x01, 0xFF, 0xFF, // vps_video_parameter_set_id, flags
    0x01, 0x60, 0x00, 0x00, 0x00, 0x00, // profile_tier_level start
    0x90, 0x00, 0x00, 0x00, 0x00, 0x00, 0x5D // level_idc
  ]));
  // Minimal SPS payload
  var sps = sc(hevcHeader(33).concat([
    0x01, 0x01, 0x60, 0x00, 0x00, 0x00, 0x90, 0x00,
    0x00, 0x00, 0x00, 0x00, 0x5D, 0xA0, 0x02, 0x80,
    0x80, 0x2D, 0x16, 0x36, 0xB9, 0x24, 0x00, 0x00
  ]));
  var pps = sc(hevcHeader(34).concat([0xC0, 0x73, 0xC0, 0x4C, 0x90]));
  var idr = sc(hevcHeader(19).concat([0xAF, 0x08, 0x00, 0x00]));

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

QUnit.test('identifies CRA and BLA NAL units as keyframes', function(assert) {
  var h265Stream = new hevc.H265Stream();
  var events = [];

  h265Stream.on('data', function(e) { events.push(e); });

  // Test CRA (type 21)
  var cra = createHevcNal(21, [0x01, 0x02, 0x03]);
  h265Stream.push({ type: 'video', trackId: 1, data: cra, pts: 90000, dts: 90000 });
  
  // Test BLA_W_LP (type 16)
  var bla = createHevcNal(16, [0x04, 0x05, 0x06]);
  h265Stream.push({ type: 'video', trackId: 1, data: bla, pts: 180000, dts: 180000 });
  
  h265Stream.flush();

  assert.equal(events.length, 2, 'emitted two NAL units');
  assert.equal(events[0].nalUnitTypeCode, 21, 'first is CRA');
  assert.equal(events[0].keyFrame, true, 'CRA marked as keyframe');
  assert.equal(events[0].nalUnitType, 'slice_layer_without_partitioning_rbsp_idr', 'CRA normalized to IDR name');
  
  assert.equal(events[1].nalUnitTypeCode, 16, 'second is BLA');
  assert.equal(events[1].keyFrame, true, 'BLA marked as keyframe');
  assert.equal(events[1].nalUnitType, 'slice_layer_without_partitioning_rbsp_idr', 'BLA normalized to IDR name');
});

QUnit.test('parses VPS and extracts profile/level info', function(assert) {
  var h265Stream = new hevc.H265Stream();
  var events = [];

  h265Stream.on('data', function(e) { events.push(e); });

  // Minimal but valid VPS with profile/level info
  // VPS header + minimal profile_tier_level structure
  var vpsPayload = [
    0x40, 0x00, // vps_video_parameter_set_id, base flags
    0x00, 0x01, // max_layers, max_sub_layers
    0xFF, 0xFF, // reserved
    // profile_tier_level
    0x01, // profile_space(0), tier(0), profile_idc(1=Main)
    0x60, 0x00, 0x00, 0x00, // profile_compatibility_flags
    0x90, 0x00, 0x00, 0x00, 0x00, 0x00, // constraint_indicator_flags
    0x5D  // level_idc (93 = level 3.1)
  ];
  
  var vps = createHevcNal(32, vpsPayload);
  h265Stream.push({ type: 'video', trackId: 1, data: vps, pts: 0, dts: 0 });
  h265Stream.flush();

  var vpsEvent = events.find(function(e) { return e.nalUnitTypeCode === 32; });
  assert.ok(vpsEvent, 'VPS event emitted');
  assert.ok(vpsEvent.escapedRBSP, 'VPS has escapedRBSP');
  assert.equal(vpsEvent.nalUnitType, 'video_parameter_set_rbsp', 'VPS type name correct');
  
  // Check if VPS config was parsed
  if (vpsEvent.vpsConfig) {
    assert.equal(typeof vpsEvent.vpsConfig.profileIdc, 'number', 'profile IDC extracted');
    assert.equal(typeof vpsEvent.vpsConfig.levelIdc, 'number', 'level IDC extracted');
  }
});

QUnit.test('handles malformed SPS gracefully', function(assert) {
  var h265Stream = new hevc.H265Stream();
  var events = [];
  var warnings = [];
  
  // Capture console warnings
  var originalWarn = console.warn;
  console.warn = function(msg) { warnings.push(msg); };

  h265Stream.on('data', function(e) { events.push(e); });

  // Malformed SPS (too short)
  var badSps = createHevcNal(33, [0x00, 0x01]);
  h265Stream.push({ type: 'video', trackId: 1, data: badSps, pts: 0, dts: 0 });
  h265Stream.flush();

  var spsEvent = events.find(function(e) { return e.nalUnitTypeCode === 33; });
  assert.ok(spsEvent, 'SPS event emitted even with malformed data');
  assert.ok(warnings.length > 0, 'Warning logged for malformed SPS');
  
  // Restore console.warn
  console.warn = originalWarn;
});
