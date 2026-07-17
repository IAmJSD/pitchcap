import { invoke, convertFileSrc } from "@tauri-apps/api/core";
import type { DeviceInfo, Edl, ProjectData, RecordOptions, RecordingStatus, Word } from "./types";

export const getDevices = () => invoke<DeviceInfo>("get_devices");
export const startSelection = () => invoke<void>("start_selection");
export const cancelSelection = () => invoke<void>("cancel_selection");
export const startRecording = (opts: RecordOptions) => invoke<void>("start_recording", { opts });
export const stopRecording = () => invoke<void>("stop_recording");
export const recordingStatus = () => invoke<RecordingStatus>("recording_status");
export const getProject = () => invoke<ProjectData | null>("get_project");
export const transcribeProject = () => invoke<Word[]>("transcribe_project");
export const exportVideo = (edl: Edl, outPath: string) =>
  invoke<string>("export_video", { edl, outPath });
export const revealInFinder = (path: string) => invoke<void>("reveal_in_finder", { path });
export const discardProject = () => invoke<void>("discard_project");

export const fileUrl = (absPath: string) => convertFileSrc(absPath);
