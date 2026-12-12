import { analyzeSpectrum, type FftFrame } from './timeline-fft';

self.onmessage = ({ data }: MessageEvent<FftFrame>) => {
  self.postMessage(analyzeSpectrum(data));
};
