import { describe, expect, it } from 'vitest';
import {
  acceptTranscript,
  joinWhisperSegments,
  stripMarkers,
} from '../../src/voice/TranscriptAcceptance';

/**
 * Real mic transcripts (whisper-server, response_format=text): whisper prints
 * one segment per line, and a segment continuing a word the decoder split
 * mid-way starts with NO leading space. The old whitespace collapse turned
 * every line break into a space, so the sidebar saw "τι συμβαίν ει." and
 * "until I say so .".
 */

const GREEK_RAW =
  ' Θέλω να πάτε online.\n Πάτε online, δείξτε και έρθετε και να μου πείτε τι συμβαίν\nει.\n';
const GREEK_JOINED =
  'Θέλω να πάτε online. Πάτε online, δείξτε και έρθετε και να μου πείτε τι συμβαίνει.';
const ENGLISH_RAW =
  " Okay, it's bad. Before we retrain, you won't until I say so\n.\n Are you saving somewhere else all these findings so next\n retrain will be faster?\n";
const ENGLISH_JOINED =
  "Okay, it's bad. Before we retrain, you won't until I say so. Are you saving somewhere else all these findings so next retrain will be faster?";

describe('joinWhisperSegments', () => {
  it('glues a word the decoder split across the line break', () => {
    expect(joinWhisperSegments('τι συμβαίν\nει.')).toBe('τι συμβαίνει.');
  });

  it('keeps whole-word segments joined by single spaces', () => {
    expect(joinWhisperSegments('one\n two\n three')).toBe('one two three');
  });

  it('treats CRLF like LF for both kinds of break', () => {
    expect(joinWhisperSegments('so\r\n.\r\n Are you\r\n saving')).toBe('so. Are you saving');
  });
});

describe('stripMarkers keeps the joined shape', () => {
  it('glues a mid-word split and trims the ends', () => {
    expect(stripMarkers('τι συμβαίν\nει.\n')).toBe('τι συμβαίνει.');
  });

  it('drops a marker line between two halves of a split word', () => {
    expect(stripMarkers('τι συμβαίν\n[BLANK_AUDIO]\nει.')).toBe('τι συμβαίνει.');
  });

  it('drops a marker line padded with spaces the way whisper-server sends it', () => {
    expect(stripMarkers('τι συμβαίν\n [BLANK_AUDIO] \nει.')).toBe('τι συμβαίνει.');
  });

  it('drops a space-padded marker line with CRLF breaks like LF', () => {
    expect(stripMarkers('τι συμβαίν\r\n [BLANK_AUDIO] \r\nει.')).toBe('τι συμβαίνει.');
  });

  it('drops a marker line at the start without leaving a space', () => {
    expect(stripMarkers('[BLANK_AUDIO]\n Πάτε online.')).toBe('Πάτε online.');
  });

  it('still replaces a marker inside a line with a space', () => {
    expect(stripMarkers('word [BLANK_AUDIO] word')).toBe('word word');
  });

  it('collapses a marker-only input to empty', () => {
    expect(stripMarkers('[BLANK_AUDIO]')).toBe('');
  });
});

describe('acceptTranscript on the real mic transcripts', () => {
  it('admits the Greek transcript with every word whole', () => {
    expect(acceptTranscript(GREEK_RAW)).toEqual({ ok: true, text: GREEK_JOINED });
  });

  it('admits the English transcript with every word whole', () => {
    expect(acceptTranscript(ENGLISH_RAW)).toEqual({ ok: true, text: ENGLISH_JOINED });
  });

  it('a CRLF copy of the Greek transcript behaves like the LF one', () => {
    expect(acceptTranscript(GREEK_RAW.replace(/\n/g, '\r\n'))).toEqual({
      ok: true,
      text: GREEK_JOINED,
    });
  });

  it('a normal multi-segment transcript still joins with single spaces', () => {
    expect(acceptTranscript(' First segment\n Second segment\n Third segment')).toEqual({
      ok: true,
      text: 'First segment Second segment Third segment',
    });
  });
});
