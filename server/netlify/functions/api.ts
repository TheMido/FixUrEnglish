import app from '../../src/app.js';

export default async (req: Request): Promise<Response> => {
  return app.fetch(req);
};

export const config = {
  path: '/*',
};
