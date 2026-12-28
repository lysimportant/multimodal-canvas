import { encodeUploadImagePreview, type UploadImagePreview } from './upload-image-preview-codec';

const worker = globalThis as unknown as {
  onmessage: (event: MessageEvent<File>) => void;
  postMessage: (result: UploadImagePreview | null) => void;
};

worker.onmessage = ({ data }) => {
  void encodeUploadImagePreview(data).then(
    (image) => worker.postMessage(image),
    () => worker.postMessage(null),
  );
};
