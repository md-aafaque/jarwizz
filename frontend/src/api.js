// The dev server passes requests on to the backend. The built desktop app is a file on the disk, so it asks the backend itself.
export const API = window.location.protocol === 'file:' ? 'http://127.0.0.1:4000' : '';
