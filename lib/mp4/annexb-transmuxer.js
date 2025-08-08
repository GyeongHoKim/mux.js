'use strict';

var Stream = require('../utils/stream.js');
var clock = require('../utils/clock');
var H264Stream = require('../codecs/h264').H264Stream;
var VIDEO_PROPERTIES = require('../constants/video-properties.js');
var mp4 = require('./mp4-generator.js');
var VideoSegmentStream = require('./transmuxer').VideoSegmentStream;

/**
 * AnnexBTransmuxer
 *
 * Transmuxes raw Annex B H.264 Access Units into fMP4 segments.
 *
 * Expected input to push(): an object with fields:
 * - data: Uint8Array containing a single Access Unit in Annex B format (one picture)
 * - pts: number (90kHz clock)
 * - dts: number (90kHz clock, optional; defaults to pts)
 *
 * Output 'data' events match mp4.Transmuxer shape:
 * {
 *   type: 'video',
 *   initSegment: Uint8Array,
 *   data: Uint8Array,
 *   captions: [],
 *   captionStreams: {},
 *   metadata: [],
 *   info: { ...VIDEO_PROPERTIES }
 * }
 */
var AnnexBTransmuxer = function (options) {
  var self = this;
  var hasFlushed = true;
  var videoTrack;
  var h264Stream;
  var videoSegmentStream;
  var forceAccessUnitDelimiter;

  options = options || {};
  forceAccessUnitDelimiter = typeof options.forceAccessUnitDelimiter === 'boolean' ?
    options.forceAccessUnitDelimiter : true;

  AnnexBTransmuxer.prototype.init.call(this);

  // initialize minimal video track; additional properties are filled from SPS/PPS
  videoTrack = {
    id: 1,
    type: 'video',
    timelineStartInfo: {
      baseMediaDecodeTime: options.baseMediaDecodeTime || 0
    }
  };

  // streams
  h264Stream = new H264Stream();
  videoSegmentStream = new VideoSegmentStream(videoTrack, options);

  // re-emit timing info for convenience
  videoSegmentStream.on('timingInfo', this.trigger.bind(this, 'videoTimingInfo'));

  // Build final segment-like events from VideoSegmentStream outputs
  videoSegmentStream.on('data', function (segment) {
    var event = {
      type: 'video',
      initSegment: mp4.initSegment([segment.track]),
      data: segment.boxes,
      captions: [],
      captionStreams: {},
      metadata: [],
      info: {}
    };

    VIDEO_PROPERTIES.forEach(function (prop) {
      event.info[prop] = segment.track[prop];
    });

    self.trigger('data', event);
  });

  videoSegmentStream.on('done', this.trigger.bind(this, 'done'));
  videoSegmentStream.on('partialdone', this.trigger.bind(this, 'partialdone'));
  videoSegmentStream.on('endedtimeline', this.trigger.bind(this, 'endedtimeline'));

  // pipe nal units to segmenter
  h264Stream.pipe(videoSegmentStream);

  this.push = function (au) {
    if (!au || !au.data || typeof au.pts !== 'number') {
      return;
    }

    // first push after a flush may adjust baseMediaDecodeTime externally
    if (hasFlushed) {
      hasFlushed = false;
    }

    var pts = au.pts;
    var dts = typeof au.dts === 'number' ? au.dts : pts;

    // optionally ensure AUD at access unit start for mux.js pipeline expectations
    var auData = au.data;

    // normalize to Annex B (ensure start codes present)
    var hasStartCode = false;
    for (var scIdx = 0; scIdx + 3 < auData.byteLength; scIdx++) {
      if (auData[scIdx] === 0x00 && auData[scIdx + 1] === 0x00 &&
        (auData[scIdx + 2] === 0x01 || (auData[scIdx + 2] === 0x00 && auData[scIdx + 3] === 0x01))) {
        hasStartCode = true;
        break;
      }
    }

    if (!hasStartCode) {
      // detect simple 4-byte length prefix for a single NAL
      if (auData.byteLength >= 4) {
        var size = (auData[0] << 24) | (auData[1] << 16) | (auData[2] << 8) | (auData[3]);
        if (size === auData.byteLength - 4) {
          var converted = new Uint8Array(4 + size);
          converted.set(new Uint8Array([0x00, 0x00, 0x00, 0x01]), 0);
          converted.set(auData.subarray(4), 4);
          auData = converted;
          hasStartCode = true;
        }
      }
      if (!hasStartCode) {
        // treat as raw RBSP NAL unit; wrap with start code
        var wrapped = new Uint8Array(4 + auData.byteLength);
        wrapped.set(new Uint8Array([0x00, 0x00, 0x00, 0x01]), 0);
        wrapped.set(auData, 4);
        auData = wrapped;
        hasStartCode = true;
      }
    }

    if (forceAccessUnitDelimiter) {
      // check first NAL type and prepend AUD if needed
      var i = 0;
      while (i + 3 < auData.byteLength && !(auData[i] === 0x00 && auData[i + 1] === 0x00 && ((auData[i + 2] === 0x01) || (auData[i + 2] === 0x00 && auData[i + 3] === 0x01)))) {
        i++;
      }
      var startCodeLen = 0;
      if (i + 3 < auData.byteLength) {
        if (auData[i + 2] === 0x01) {
          startCodeLen = 3;
        } else if (auData[i + 2] === 0x00 && auData[i + 3] === 0x01) {
          startCodeLen = 4;
        }
      }
      if (startCodeLen > 0) {
        var nalHeader = auData[i + startCodeLen];
        var nalType = nalHeader & 0x1f;
        if (nalType !== 9) {
          var audPrefix = new Uint8Array([0x00, 0x00, 0x00, 0x01, 0x09, 0x01]);
          var combined = new Uint8Array(audPrefix.byteLength + auData.byteLength);
          combined.set(audPrefix, 0);
          combined.set(auData, audPrefix.byteLength);
          auData = combined;
        }
      }
    }

    // feed whole Access Unit as one packet to H264Stream
    h264Stream.push({
      type: 'video',
      trackId: 1,
      data: auData,
      pts: pts,
      dts: dts
    });
  };

  this.flush = function () {
    hasFlushed = true;
    h264Stream.flush();
  };

  this.partialFlush = function () {
    h264Stream.partialFlush();
  };

  this.setBaseMediaDecodeTime = function (baseMediaDecodeTime) {
    if (!options.keepOriginalTimestamps) {
      videoTrack.timelineStartInfo.baseMediaDecodeTime = baseMediaDecodeTime;
    }
  };

  this.reset = function () {
    h264Stream.reset();
    videoSegmentStream.reset();
  };

  this.endTimeline = function () {
    h264Stream.endTimeline();
  };
};

AnnexBTransmuxer.prototype = new Stream();

module.exports = AnnexBTransmuxer;


