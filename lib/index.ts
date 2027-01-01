import {
	type IFormat,
	parseFromTokenizer,
	TrackType,
	UnexpectedFileContentError,
} from "music-metadata";
import type { Detector } from "file-type";
import type { ITokenizer } from "strtok3"; // ToDo: export from file-type

const parserOptions = {
	duration: false,
	includeChapters: false,
	skipCovers: true,
	skipPostHeaders: true,
	mkvUseIndex: true,
};

function matchesHeader(data: Uint8Array, header: Uint8Array | number[]) {
	if (data.length < header.length) return false;
	for (let i = 0; i < header.length; i++) {
		if (data[i] !== header[i]) return false;
	}
	return true;
}

function stringMatchesHeader(data: Uint8Array, header: string) {
	const expected = new TextEncoder().encode(header);
	return matchesHeader(data, expected);
}

/**
 * Read the format of a media file, up to the point where it is sufficient to determine the type.
 * @param isSufficient Whether the format read so far is sufficient
 */
async function readFormat(
	tokenizer: ITokenizer,
	isSufficient: (format: IFormat) => boolean,
): Promise<IFormat> {
	let partial: IFormat | undefined;
	const formatIsSufficient = new Error("Format is sufficient");
	try {
		const { format } = await parseFromTokenizer(tokenizer, {
			...parserOptions,
			observer: ({ metadata }) => {
				partial = metadata.format;
				if (isSufficient(partial)) {
					// Cancel parsing, without aborting the tokenizer, which belongs to the caller
					throw formatIsSufficient;
				}
			},
		});
		return format;
	} catch (error) {
		// Once the type is known, the rest of the file is irrelevant, such as it being truncated.
		// The observer is not triggered by every change, so check again.
		// Other errors, such as an aborted or failed read, are for the caller.
		const endsEarly =
			error === formatIsSufficient ||
			error instanceof UnexpectedFileContentError ||
			(error instanceof Error && error.name === "EndOfStreamError");
		if (endsEarly && partial && isSufficient(partial)) return partial;
		throw error;
	}
}

function hasTracks(format: IFormat): boolean {
	return format.trackInfo.length > 0;
}

/**
 * Whether it is known if there is video.
 * For MP4 and Matroska, music-metadata sets this once the tracks are read.
 */
function knowsVideo({ hasVideo }: IFormat): boolean {
	return hasVideo !== undefined;
}

function hasTrack(format: IFormat, type: TrackType): boolean {
	return format.trackInfo.some((track) => track.type === type);
}

/**
 * Whether there is audio and no video.
 * Without any track, the file is not taken as audio, as file-type does.
 */
function hasOnlyAudio(format: IFormat): boolean {
	return (
		hasTrack(format, TrackType.audio) && !hasTrack(format, TrackType.video)
	);
}

async function detectType(tokenizer: ITokenizer) {
	const buffer = new Uint8Array(16);
	await tokenizer.peekBuffer(buffer, { mayBeLess: true });

	if (
		matchesHeader(
			buffer,
			[
				0x30, 0x26, 0xb2, 0x75, 0x8e, 0x66, 0xcf, 0x11, 0xa6, 0xd9, 0x00, 0xaa,
				0x00, 0x62, 0xce, 0x6c,
			],
		)
	) {
		const format = await readFormat(tokenizer, hasTracks);
		if (hasTrack(format, TrackType.video)) {
			const hasWindowsMediaVideo = format.trackInfo?.some(
				(track) =>
					track.type === TrackType.video &&
					["WMV1", "WMV2", "WMV3", "WVC1"].includes(track.codecId ?? ""),
			);
			return {
				ext: hasWindowsMediaVideo ? "wmv" : "asf",
				mime: "video/x-ms-asf",
			};
		}

		if (hasTrack(format, TrackType.audio)) {
			const hasWindowsMediaAudio = format.trackInfo?.some(
				(track) =>
					track.type === TrackType.audio &&
					["0x0160", "0x0161", "0x0162", "0x0163"].includes(
						track.codecId ?? "",
					),
			);
			return {
				ext: hasWindowsMediaAudio ? "wma" : "asf",
				mime: "audio/x-ms-asf",
			};
		}

		return { ext: "asf", mime: "application/vnd.ms-asf" };
	}

	if (matchesHeader(buffer, [0x1a, 0x45, 0xdf, 0xa3])) {
		const { container, hasAudio, hasVideo } = await readFormat(
			tokenizer,
			knowsVideo,
		);
		// Without any track, the file is not taken as audio, as file-type does
		const onlyAudio = hasAudio && !hasVideo;
		switch (container) {
			case "EBML/matroska":
				return onlyAudio
					? {
							ext: "mka",
							mime: "audio/matroska",
						}
					: {
							ext: "mkv",
							mime: "video/matroska",
						};
			case "EBML/webm":
				return onlyAudio
					? {
							ext: "webm",
							mime: "audio/webm",
						}
					: {
							ext: "webm",
							mime: "video/webm",
						};
		}
	}

	// RIFF is also used by WAV and others, so check the form type too
	if (
		stringMatchesHeader(buffer, "RIFF") &&
		stringMatchesHeader(buffer.subarray(8), "AVI ")
	) {
		// The hdrl list holds the headers of all streams, and comes before the media data
		const format = await readFormat(tokenizer, hasTracks);
		return hasOnlyAudio(format)
			? {
					ext: "avi",
					mime: "audio/vnd.avi",
				}
			: {
					ext: "avi",
					mime: "video/vnd.avi",
				};
	}

	if (stringMatchesHeader(buffer.subarray(4), "ftyp")) {
		// Set together, once the tracks are read; the track list may still be incomplete then
		const { hasAudio, hasVideo } = await readFormat(tokenizer, knowsVideo);
		// Without any track, the file is not taken as audio, as file-type does
		return hasAudio && !hasVideo
			? {
					ext: "m4a",
					mime: "audio/mp4",
				}
			: {
					ext: "mp4",
					mime: "video/mp4",
				};
	}

	if (stringMatchesHeader(buffer, "OggS")) {
		// Audio may be followed by video, so only video is conclusive
		const format = await readFormat(tokenizer, ({ hasVideo }) => !!hasVideo);

		if (format.hasVideo) {
			return {
				ext: "ogv",
				mime: "video/ogg",
			};
		}

		if (format.codec) {
			if (format.codec.startsWith("Opus")) {
				return {
					ext: "opus",
					mime: "audio/ogg; codecs=opus",
				};
			}

			if (format.codec.startsWith("Vorbis")) {
				return {
					ext: "ogg",
					mime: "audio/ogg; codecs=vorbis",
				};
			}

			if (format.codec.startsWith("Speex")) {
				return {
					ext: "spx",
					mime: "audio/ogg; codecs=speex",
				};
			}

			if (format.codec.startsWith("FLAC")) {
				return {
					ext: "flac",
					mime: "audio/ogg; codecs=flac",
				};
			}
		}

		return {
			ext: "ogg",
			mime: "audio/ogg",
		};
	}
}

/**
 * Errors about the content of the file, thrown by music-metadata or by reading past the end of the file.
 * Compared by name, as more than one copy of music-metadata may be installed.
 */
const contentErrors = new Set([
	"CouldNotDetermineFileTypeError",
	"UnsupportedFileTypeError",
	"UnexpectedFileContentError",
	"FieldDecodingError",
	"InternalParserError",
	"EndOfStreamError",
]);

export const detectAv: Detector = {
	id: "av",
	/**
	 * Does not throw for a broken or unsupported file, but returns `undefined`:
	 * an error would make all of file-type fail.
	 * An aborted or failed read of the source is passed on.
	 */
	detect: async (tokenizer: ITokenizer) => {
		try {
			return await detectType(tokenizer);
		} catch (error) {
			if (error instanceof Error && contentErrors.has(error.name)) {
				return undefined;
			}
			throw error;
		}
	},
};
