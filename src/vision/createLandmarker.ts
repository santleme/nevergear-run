import { FilesetResolver, PoseLandmarker } from '@mediapipe/tasks-vision';

/** Shares the same local-only model and settings between the detector and playable trail. */
export async function createPoseLandmarker(): Promise<PoseLandmarker> {
  const model =
    new URLSearchParams(location.search).get('model') === 'lite'
      ? 'pose_landmarker_lite.59929e1d.task'
      : 'pose_landmarker_full.5134a3aa.task';
  const vision = await FilesetResolver.forVisionTasks('/mediapipe/wasm');
  const create = (delegate: 'GPU' | 'CPU') =>
    PoseLandmarker.createFromOptions(vision, {
      baseOptions: { modelAssetPath: `/mediapipe/models/${model}`, delegate },
      runningMode: 'VIDEO',
      numPoses: 1,
      minPoseDetectionConfidence: 0.5,
      minPosePresenceConfidence: 0.38,
      minTrackingConfidence: 0.38,
    });
  return create('GPU').catch(() => create('CPU'));
}
