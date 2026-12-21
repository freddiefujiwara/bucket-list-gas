// The property-based and meter tests dynamically import fresh copies
// of the module and run many generated cases; on slow CI runners the
// default 5s timeout is occasionally exceeded, so allow more time.
export default {
  test: {
    testTimeout: 20000,
    hookTimeout: 20000,
  },
};
