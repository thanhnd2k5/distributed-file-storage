// Import Dependencies
import { Link } from "react-router";

// Local Imports
import Error404Magnify from "assets/illustrations/error-404-magnify.svg?react";
import { Page } from "components/shared/Page";
import { Button } from "components/ui";
import { useThemeContext } from "app/contexts/theme/context";
import { useHover } from "hooks";

// ----------------------------------------------------------------------

export default function Error404() {
  const { primaryColorScheme: primary, isDark } = useThemeContext();
  const [btnRef, btnHovered] = useHover();

  return (
    <Page title="Không tìm thấy trang (404)">
      <main className="min-h-100vh grid w-full grow grid-cols-1 place-items-center">
        <div className="w-full max-w-2xl p-6 text-center">
          <Error404Magnify
            className="w-full"
            style={{
              "--primary": isDark ? primary[500] : primary[600],
              "--primary-light": primary[300],
            }}
          />
          <p className="pt-4 text-xl font-semibold text-gray-800 dark:text-dark-50">
            Không tìm thấy đường dẫn này
          </p>
          <p className="pt-2 text-gray-500 dark:text-dark-200">
            Route không tồn tại hoặc đã bị gỡ khỏi kho lưu trữ V2.
          </p>
          <div className="mt-8">
            <Button
              component={Link}
              to="/"
              ref={btnRef}
              isGlow={btnHovered}
              color="primary"
              className="h-11 text-base"
            >
              Về trang chủ V2
            </Button>
          </div>
        </div>
      </main>
    </Page>
  );
}
