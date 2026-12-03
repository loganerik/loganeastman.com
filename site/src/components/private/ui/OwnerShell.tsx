// Mounted once per page for the signed-in owner: the toast, the confirm sheet, and the receipt that follows a capture.
import Toaster from './Toaster';
import ConfirmHost from './ConfirmHost';
import CaptureReceipt from './CaptureReceipt';
export default function OwnerShell() {
  return (<><Toaster /><ConfirmHost /><CaptureReceipt /></>);
}
