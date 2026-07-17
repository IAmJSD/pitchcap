export interface AvDevice {
  index: number;
  name: string;
}

export interface DeviceInfo {
  cameras: AvDevice[];
  mics: AvDevice[];
  loopback: AvDevice | null;
}

export interface Region {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface RecordOptions {
  region: Region;
  /** avfoundation device names (indices shift when Continuity Cameras appear) */
  camera: string | null;
  mic: string | null;
  system: string | null;
}

export interface ProjectMeta {
  id: string;
  region: Region;
  files: Record<string, string>;
  durations: Record<string, number>;
  width: number;
  height: number;
  started_at: number;
  stopped_at: number;
}

export interface ProjectData {
  dir: string;
  meta: ProjectMeta;
  paths: Record<string, string>;
}

export interface RecordingStatus {
  recording: boolean;
  started_at: number | null;
  sources: string[];
}

/** Word timestamps in mic-file time (seconds). */
export interface Word {
  text: string;
  start: number;
  end: number;
}

export interface NormRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface CamLayer {
  x: number;
  y: number;
  scale: number;
  deleted: boolean;
}

export interface Edl {
  segments: { start: number; end: number; speed: number }[];
  crop: NormRect | null;
  camera: { x: number; y: number; scale: number } | null;
  include_mic: boolean;
  include_system: boolean;
  /**
   * Camera slices in screen-clock time, each with an optional transform
   * (null = the top-level camera default). null = whole duration, default position.
   */
  camera_ranges:
    | { start: number; end: number; cam: { x: number; y: number; scale: number } | null }[]
    | null;
  mic_ranges: { start: number; end: number }[] | null;
  system_ranges: { start: number; end: number }[] | null;
}
