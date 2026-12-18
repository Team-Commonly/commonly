import { fireEvent, screen, waitFor } from '@testing-library/react';

/**
 * F630: a plain visit to Bring your own opens on the compact "Run it here"
 * form when the instance can host. A test of the full page gets there the way
 * a person does, with "Other ways to connect", which shows the cards with
 * nothing picked, as a plain visit did before.
 */
export const toOtherWays = async (): Promise<void> => {
  fireEvent.click(await screen.findByTestId('byo-other-ways'));
};

/**
 * For a helper shared by tests with and without hosting: waits for the first
 * screen to settle, then leaves the compact form if that is what it shows.
 */
export const pastHostedDefault = async (): Promise<void> => {
  await waitFor(() => expect(screen.queryByTestId('byo-pending')).toBeNull());
  const other = screen.queryByTestId('byo-other-ways');
  if (other) fireEvent.click(other);
};
