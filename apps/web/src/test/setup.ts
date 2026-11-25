import { configure } from '@testing-library/react';

// The first render of a file loads the whole router + kit; on a loaded machine that exceeds the 1 s default.
configure({ asyncUtilTimeout: 10_000 });
