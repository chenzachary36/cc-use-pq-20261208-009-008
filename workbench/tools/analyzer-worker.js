import {analyzePixels} from './histogram.js';

self.addEventListener('message',event => {
  const input = event.data;
  try {
    const pixels = new Uint8Array(input.buffer);
    const result = analyzePixels(pixels,input.width,input.height,input.threshold);
    self.postMessage({id:input.id,result});
  } catch (error) {
    self.postMessage({id:input.id,error:error.message});
  }
});
