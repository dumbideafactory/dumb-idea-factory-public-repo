/**
 * The welcome screen. It carries one line of DISCLAIMER.md (the app is independent, and
 * drivers obey traffic laws), and its button ends the welcome.
 */
import { render, screen, fireEvent } from "@testing-library/react-native";
import Onboarding from "./Onboarding";

test("the welcome says the app is independent and asks drivers to obey traffic laws", async () => {
  await render(<Onboarding visible onDone={jest.fn()} />);
  expect(
    screen.getByText(
      "An independent, open-source app, not affiliated with any event, film or data provider. Always obey traffic laws."
    )
  ).toBeTruthy();
});

test("Get started ends the welcome", async () => {
  const onDone = jest.fn();
  await render(<Onboarding visible onDone={onDone} />);
  await fireEvent.press(screen.getByLabelText("Get started"));
  expect(onDone).toHaveBeenCalledTimes(1);
});

test("nothing shows while the welcome is not due", async () => {
  await render(<Onboarding visible={false} onDone={jest.fn()} />);
  expect(screen.queryByText(/Always obey traffic laws/)).toBeNull();
});
