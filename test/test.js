import path from "node:path";
import { readFile } from "node:fs/promises";
import { fromBuffer } from "strtok3";
import { fileURLToPath } from "node:url";
import {
	fileTypeFromFile,
	fileTypeFromBuffer,
	fileTypeFromStream,
} from "file-type";
import { describe, it } from "mocha";
import { assert } from "chai";

import { detectAv } from "../lib/index.js";

const filename = fileURLToPath(import.meta.url);
const dirname = path.dirname(filename);

function getSamplePath(filename) {
	return path.join(dirname, "fixture", filename);
}

describe("AV Detector", () => {
	describe("Matroska", () => {
		it("audio (mka)", async () => {
			const type = await fileTypeFromFile(getSamplePath("audio.mka"), {
				customDetectors: [detectAv],
			});
			assert.strictEqual(type.ext, "mka");
			assert.strictEqual(type.mime, "audio/matroska");
		});

		it("video (mkv)", async () => {
			const type = await fileTypeFromFile(
				getSamplePath("SampleVideo_360x240_1mb.mkv"),
				{ customDetectors: [detectAv] },
			);
			assert.strictEqual(type.ext, "mkv");
			assert.strictEqual(type.mime, "video/matroska");
		});

		/**
		 * Run the detector on a file and count how often the tokenizer skips data.
		 * Without the SeekHead index, every Cluster before Tracks costs a skip.
		 */
		async function detectCountingSkips(filename) {
			const tokenizer = fromBuffer(await readFile(getSamplePath(filename)));
			let skips = 0;
			const ignore = tokenizer.ignore.bind(tokenizer);
			tokenizer.ignore = (length) => {
				++skips;
				return ignore(length);
			};
			const type = await detectAv.detect(tokenizer);
			return { type, skips, position: tokenizer.position };
		}

		/**
		 * Offset of the first Cluster element.
		 * Its ID also occurs as SeekID in a SeekHead, where it follows the SeekID header 0x53ab 0x84.
		 */
		function firstClusterOffset(data) {
			const id = Buffer.from("1f43b675", "hex");
			for (let i = data.indexOf(id); i >= 0; i = data.indexOf(id, i + 1)) {
				if (!(data[i - 2] === 0xab && data[i - 1] === 0x84)) return i;
			}
			return -1;
		}

		for (const filename of [
			"SampleVideo_360x240_1mb.mkv", // audio and video
			"many-clusters.mkv", // only video
			"many-clusters-no-seekhead.mkv", // only video, without SeekHead
		]) {
			it(`stops reading once the tracks are known: ${filename}`, async () => {
				const cluster = firstClusterOffset(
					await readFile(getSamplePath(filename)),
				);
				assert.isAbove(cluster, 0);
				const { type, position } = await detectCountingSkips(filename);
				assert.deepEqual(type, { ext: "mkv", mime: "video/matroska" });
				assert.isAtMost(position, cluster, "should not read any Cluster");
			});
		}

		// Cut off halfway, so the SeekHead points past the end of the data
		for (const filename of [
			"many-clusters.mkv", // only video
			"tracks-after-cluster.mkv", // audio and video
		]) {
			it(`truncated stream: ${filename}`, async () => {
				const data = await readFile(getSamplePath(filename));
				const half = data.subarray(0, data.length / 2);
				assert.deepEqual(
					await fileTypeFromStream(new Blob([half]).stream(), {
						customDetectors: [detectAv],
					}),
					{ ext: "mkv", mime: "video/matroska" },
				);
			});
		}

		// tracks-after-cluster.mkv stores Tracks after the first Cluster
		for (const name of ["AbortError", "Error"]) {
			it(`rejects when reading fails before the tracks: ${name}`, async () => {
				const tokenizer = fromBuffer(
					await readFile(getSamplePath("tracks-after-cluster.mkv")),
				);
				const failure = Object.assign(new Error("Read failed"), { name });
				const ignore = tokenizer.ignore.bind(tokenizer);
				tokenizer.ignore = async (length) => {
					if (length > 100) throw failure; // The skip over the first Cluster
					return ignore(length);
				};
				let thrown;
				try {
					await detectAv.detect(tokenizer);
				} catch (error) {
					thrown = error;
				}
				assert.strictEqual(thrown, failure);
			});
		}

		it("truncated stream, cut off before the tracks", async () => {
			const data = await readFile(getSamplePath("tracks-after-cluster.mkv"));
			assert.isUndefined(
				await fileTypeFromStream(new Blob([data.subarray(0, 300)]).stream(), {
					customDetectors: [detectAv],
				}),
			);
		});

		// Tracks is stored after the first Cluster, and the SeekHead lists Cues before Tracks
		it("does not skip Tracks stored after a Cluster", async () => {
			const { type, skips } = await detectCountingSkips(
				"tracks-after-cluster.mkv",
			);
			assert.deepEqual(type, { ext: "mkv", mime: "video/matroska" });
			assert.isBelow(skips, 50, "Clusters should be skipped via the index");
		});

		/** An EBML element, with a 2-byte size */
		const element = (id, ...parts) => {
			const body = Buffer.concat(parts);
			return Buffer.concat([
				Buffer.from(id, "hex"),
				Buffer.from([0x40 | (body.length >> 8), body.length & 0xff]),
				body,
			]);
		};

		// Without a Tracks element, only a Cluster in the Segment
		for (const [docType, ext, mime] of [
			["matroska", "mkv", "video/matroska"],
			["webm", "webm", "video/webm"],
		]) {
			it(`without any track, as file-type: ${docType}`, async () => {
				const file = Buffer.concat([
					element("1a45dfa3", element("4282", Buffer.from(docType))),
					element(
						"18538067",
						element("1f43b675", element("e7", Buffer.from([0]))),
					),
				]);
				const options = { customDetectors: [detectAv] };
				assert.deepEqual(await fileTypeFromBuffer(file), { ext, mime });
				assert.deepEqual(await fileTypeFromBuffer(file, options), {
					ext,
					mime,
				});
			});
		}

		// Only the EBML header, without a Segment, as in a test of fastmcp
		it("without a Segment, as file-type: webm", async () => {
			const file = element("1a45dfa3", element("4282", Buffer.from("webm")));
			const options = { customDetectors: [detectAv] };
			const expected = { ext: "webm", mime: "video/webm" };
			assert.deepEqual(await fileTypeFromBuffer(file), expected);
			assert.deepEqual(await fileTypeFromBuffer(file, options), expected);
		});

		// RFC 9559, section 6.3: the second SeekHead only refers to Clusters, the first one to all other elements
		it("does not skip Tracks listed in the first of two SeekHeads", async () => {
			const seekHead = (id, position) =>
				element(
					"114d9b74",
					element(
						"4dbb",
						element("53ab", Buffer.from(id, "hex")),
						element("53ac", Buffer.from([position])),
					),
				);
			const track = (number, type, codec) =>
				element(
					"ae",
					element("d7", Buffer.from([number])),
					element("83", Buffer.from([type])),
					element("86", Buffer.from(codec)),
				);

			const cluster = element("1f43b675", element("e7", Buffer.from([0])));
			const tracks = element(
				"1654ae6b",
				track(1, 1, "V_VP8"),
				track(2, 2, "A_OPUS"),
			);
			const tracksAt = 2 * seekHead("1654ae6b", 0).length + cluster.length;
			const file = Buffer.concat([
				element("1a45dfa3", element("4282", Buffer.from("matroska"))),
				element(
					"18538067",
					seekHead("1654ae6b", tracksAt),
					seekHead("1f43b675", tracksAt + tracks.length),
					cluster,
					tracks,
					cluster,
				),
			]);
			assert.deepEqual(await detectAv.detect(fromBuffer(file)), {
				ext: "mkv",
				mime: "video/matroska",
			});
		});
	});

	describe("WebM", () => {
		it("WebM audio only", async () => {
			const type = await fileTypeFromFile(getSamplePath("audio.webm"), {
				customDetectors: [detectAv],
			});
			assert.strictEqual(type.ext, "webm");
			assert.strictEqual(type.mime, "audio/webm");
		});

		it("WebM audio and video", async () => {
			const type = await fileTypeFromFile(
				getSamplePath("audio_and_video.webm"),
				{ customDetectors: [detectAv] },
			);
			assert.strictEqual(type.ext, "webm");
			assert.strictEqual(type.mime, "video/webm");
		});

		it("WebM video only", async () => {
			const type = await fileTypeFromFile(
				getSamplePath("sample-webm-files-sample_960x540.webm"),
				{ customDetectors: [detectAv] },
			);
			assert.strictEqual(type.ext, "webm");
			assert.strictEqual(type.mime, "video/webm");
		});
	});

	describe("MP4", () => {
		it("audio (m4a)", async () => {
			const type = await fileTypeFromFile(
				getSamplePath("Apple  voice memo.m4a"),
				{ customDetectors: [detectAv] },
			);
			assert.strictEqual(type.ext, "m4a");
			assert.strictEqual(type.mime, "audio/mp4");
		});

		it("video (mp4)", async () => {
			const type = await fileTypeFromFile(
				getSamplePath("SampleVideo_360x240_1mb.mp4"),
				{ customDetectors: [detectAv] },
			);
			assert.strictEqual(type.ext, "mp4");
			assert.strictEqual(type.mime, "video/mp4");
		});

		// Only the ftyp box, as in a DASH initialization stub, or followed by zeros
		for (const padding of [0, 4000]) {
			it(`without any track, as file-type: ftyp and ${padding} zeros`, async () => {
				const data = await readFile(
					getSamplePath("SampleVideo_360x240_1mb.mp4"),
				);
				const ftyp = data.subarray(0, data.readUInt32BE(0));
				assert.strictEqual(ftyp.toString("latin1", 4, 8), "ftyp");
				const file = Buffer.concat([ftyp, Buffer.alloc(padding)]);
				const options = { customDetectors: [detectAv] };
				const expected = { ext: "mp4", mime: "video/mp4" };
				assert.deepEqual(await fileTypeFromBuffer(file), expected);
				assert.deepEqual(await fileTypeFromBuffer(file, options), expected);
			});
		}

		// Fragmented: the moov box comes first, the media data follows in fragments
		for (const [filename, ext, mime] of [
			["fragmented.mp4", "mp4", "video/mp4"],
			["fragmented.m4a", "m4a", "audio/mp4"],
		]) {
			it(`stops reading after the moov box: ${filename}`, async () => {
				const data = await readFile(getSamplePath(filename));
				// The box header: 4 bytes size, then the type
				const firstFragment = data.indexOf("moof") - 4;
				assert.isAbove(firstFragment, 0);
				const tokenizer = fromBuffer(data);
				assert.deepEqual(await detectAv.detect(tokenizer), { ext, mime });
				assert.isAtMost(
					tokenizer.position,
					firstFragment,
					"should not read fragments",
				);
			});
		}
	});

	describe("Windows Media File", () => {
		it("audio (wma)", async () => {
			const type = await fileTypeFromFile(getSamplePath("sample-3.wma"), {
				customDetectors: [detectAv],
			});
			assert.strictEqual(type.ext, "wma");
			assert.strictEqual(type.mime, "audio/x-ms-asf");
		});

		it("video with a non-Windows Media codec (asf)", async () => {
			const type = await fileTypeFromFile(
				getSamplePath("sample-wmv-files-sample_960x540.wmv"),
				{ customDetectors: [detectAv] },
			);
			assert.strictEqual(type.ext, "asf");
			assert.strictEqual(type.mime, "video/x-ms-asf");
		});
	});

	describe("ASF track classification", () => {
		it("rejects incomplete or mismatched ASF header GUIDs", async () => {
			const data = await readFile(getSamplePath("video.wmv"));
			for (const length of [0, 10, 15]) {
				assert.isUndefined(
					await detectAv.detect(fromBuffer(data.subarray(0, length))),
				);
			}
			const invalid = new Uint8Array(data);
			invalid[15] ^= 1;
			assert.isUndefined(await detectAv.detect(fromBuffer(invalid)));
		});

		it("detects audio-first ASF from buffers and streams", async () => {
			const data = await readFile(getSamplePath("audio-first.wmv"));
			const options = { customDetectors: [detectAv] };
			const expected = { ext: "wmv", mime: "video/x-ms-asf" };
			assert.deepEqual(await fileTypeFromBuffer(data, options), expected);
			assert.deepEqual(
				await fileTypeFromStream(new Blob([data]).stream(), options),
				expected,
			);
		});

		for (const [filename, ext, mime] of [
			["video.wmv", "wmv", "video/x-ms-asf"],
			["audio-first.wmv", "wmv", "video/x-ms-asf"],
			["audio.asf", "asf", "audio/x-ms-asf"],
		]) {
			it(filename, async () => {
				const type = await fileTypeFromFile(getSamplePath(filename), {
					customDetectors: [detectAv],
				});
				assert.deepEqual(type, { ext, mime });
			});
		}
	});

	describe("AVI", () => {
		for (const [filename, mime] of [
			["audio-only.avi", "audio/vnd.avi"],
			["video-audio.avi", "video/vnd.avi"],
			["video-only.avi", "video/vnd.avi"],
			["audio-first.avi", "video/vnd.avi"], // the audio stream comes before the video
		]) {
			it(filename, async () => {
				const type = await fileTypeFromFile(getSamplePath(filename), {
					customDetectors: [detectAv],
				});
				assert.deepEqual(type, { ext: "avi", mime });
			});

			it(`stops reading before the media data: ${filename}`, async () => {
				const data = await readFile(getSamplePath(filename));
				// The media data is in the LIST chunk of type movi, after the stream headers
				const media = data.indexOf("movi");
				assert.isAbove(media, 0);
				const tokenizer = fromBuffer(data);
				assert.deepEqual(await detectAv.detect(tokenizer), {
					ext: "avi",
					mime,
				});
				assert.isBelow(tokenizer.position, media, "should not read movi");
			});
		}

		it("leaves WAV to file-type", async () => {
			const wav = Buffer.alloc(44);
			wav.write("RIFF", 0);
			wav.writeUInt32LE(36, 4);
			wav.write("WAVE", 8);
			const tokenizer = fromBuffer(wav);
			assert.isUndefined(await detectAv.detect(tokenizer));
			assert.strictEqual(tokenizer.position, 0, "should not read");
		});
	});

	// A broken file must not make file-type fail: the detector returns undefined instead of throwing
	describe("Broken or unsupported content", () => {
		for (const [name, getData] of [
			// From the fixtures of file-type
			["MP4 with a short ftyp box (fixture.3g2)", "fixture.3g2"],
			[
				"MP4 with a truncated ftyp box (fixture-isomv2.mp4)",
				"fixture-isomv2.mp4",
			],
			["truncated MP4 (fixture-mp4v2.mp4)", "fixture-mp4v2.mp4"],
			["truncated MP4 (fixture-isom.mp4)", "fixture-isom.mp4"],
			["corrupt Matroska (fixture-corrupt.mkv)", "fixture-corrupt.mkv"],
			// From the samples of music-metadata
			["ASF with a header object of size 0 (CWE-835.wma)", "CWE-835.wma"],
			// From a test of fastmcp: an ftyp box with only the major brand
			["MP4 ftyp box of 12 bytes", Buffer.from("AAAADGZ0eXBpc29t", "base64")],
		]) {
			it(name, async () => {
				const data =
					typeof getData === "string"
						? await readFile(getSamplePath(getData))
						: getData;
				assert.isUndefined(await detectAv.detect(fromBuffer(data)));
				// Does not throw through file-type either
				await fileTypeFromBuffer(data, { customDetectors: [detectAv] });
			});
		}
	});

	describe("Ogg", () => {
		it("audio (ogg/Vorbis)", async () => {
			const type = await fileTypeFromFile(getSamplePath("audio.vorbis.ogg"), {
				customDetectors: [detectAv],
			});
			assert.strictEqual(type.ext, "ogg");
			assert.strictEqual(type.mime, "audio/ogg; codecs=vorbis");
		});

		it("audio (ogg/Speex)", async () => {
			const type = await fileTypeFromFile(getSamplePath("audio.speex.ogg"), {
				customDetectors: [detectAv],
			});
			assert.strictEqual(type.ext, "spx");
			assert.strictEqual(type.mime, "audio/ogg; codecs=speex");
		});

		it("audio (ogg/Opus)", async () => {
			const type = await fileTypeFromFile(getSamplePath("audio.opus.ogg"), {
				customDetectors: [detectAv],
			});
			assert.strictEqual(type.ext, "opus");
			assert.strictEqual(type.mime, "audio/ogg; codecs=opus");
		});

		it("audio (ogg/FLAC)", async () => {
			const type = await fileTypeFromFile(getSamplePath("audio.flac.ogg"), {
				customDetectors: [detectAv],
			});
			assert.strictEqual(type.ext, "flac");
			assert.strictEqual(type.mime, "audio/ogg; codecs=flac");
		});

		it("video (ogv)", async () => {
			const type = await fileTypeFromFile(getSamplePath("echo-hereweare.ogv"), {
				customDetectors: [detectAv],
			});
			assert.strictEqual(type.ext, "ogv");
			assert.strictEqual(type.mime, "video/ogg");
		});

		it("stops reading once a video stream is found", async () => {
			const data = await readFile(getSamplePath("short.ogv"));
			const tokenizer = fromBuffer(data);
			const type = await detectAv.detect(tokenizer);
			assert.deepEqual(type, { ext: "ogv", mime: "video/ogg" });
			assert.isBelow(tokenizer.position, 1024);
		});
	});
});
