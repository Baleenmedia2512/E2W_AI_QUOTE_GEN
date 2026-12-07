import React from 'react';
import { Box, HStack, VStack, Text, Icon } from '@chakra-ui/react';
import { FiHome, FiEye, FiClock } from 'react-icons/fi';
import { useHistory, useLocation } from 'react-router-dom';
import './BottomNav.css';

interface NavItem {
  path: string;
  icon: any;
  label: string;
}

/** Docs (/documents) removed from tab bar — page/route kept unused. */
const navItems: NavItem[] = [
  { path: '/', icon: FiHome, label: 'Chat' },
  { path: '/history', icon: FiClock, label: 'History' },
  { path: '/preview', icon: FiEye, label: 'Preview' },
];

const BottomNav: React.FC = () => {
  const history = useHistory();
  const location = useLocation();

  const handleNavigate = (path: string) => {
    // Add haptic-like animation feel
    const button = document.activeElement as HTMLElement;
    if (button) {
      button.style.transform = 'scale(0.92)';
      setTimeout(() => {
        button.style.transform = 'scale(1)';
      }, 100);
    }
    history.push(path);
  };

  return (
    <Box
      className="bottom-nav"
      as="nav"
      aria-label="Main navigation"
      position="fixed"
      bottom="0"
      left="0"
      right="0"
      bg="white"
      borderTop="1px solid"
      borderColor="gray.200"
      boxShadow="0 -2px 10px rgba(0, 0, 0, 0.05)"
      zIndex={1000}
      pb="env(safe-area-inset-bottom)"
      display={{ base: 'block', md: 'none' }} // Only show on mobile
    >
      <HStack
        className="bottom-nav__tabs"
        spacing={0}
        justify="space-evenly"
        align="center"
        h="64px"
        minH="64px"
        px={2}
        maxW="420px"
        mx="auto"
        w="100%"
      >
        {navItems.map((item) => {
          const isActive = location.pathname === item.path;
          return (
            <VStack
              key={item.path}
              className="bottom-nav__tab"
              spacing={0}
              flex={1}
              maxW="160px"
              h="full"
              minH="44px"
              justify="center"
              cursor="pointer"
              onClick={() => handleNavigate(item.path)}
              transition="all 0.2s cubic-bezier(0.4, 0, 0.2, 1)"
              role="button"
              aria-label={item.label}
              aria-current={isActive ? 'page' : undefined}
              tabIndex={0}
              onKeyDown={(e) => {
                if (e.key === 'Enter' || e.key === ' ') {
                  e.preventDefault();
                  handleNavigate(item.path);
                }
              }}
              _focusVisible={{
                outline: '2px solid',
                outlineColor: 'brand.500',
                outlineOffset: '-2px',
              }}
              _active={{
                transform: 'scale(0.92)',
              }}
            >
              <Box
                position="relative"
                display="flex"
                alignItems="center"
                justifyContent="center"
                w="56px"
                h="32px"
                borderRadius="16px"
                bg={isActive ? 'brand.500' : 'transparent'}
                transition="all 0.3s cubic-bezier(0.4, 0, 0.2, 1)"
                mb={1}
              >
                <Icon
                  as={item.icon}
                  boxSize={isActive ? '22px' : '24px'}
                  color={isActive ? 'white' : 'gray.500'}
                  transition="all 0.3s cubic-bezier(0.4, 0, 0.2, 1)"
                />
              </Box>
              <Text
                fontSize="11px"
                fontWeight={isActive ? '600' : '500'}
                color={isActive ? 'brand.500' : 'gray.600'}
                transition="all 0.3s cubic-bezier(0.4, 0, 0.2, 1)"
              >
                {item.label}
              </Text>
            </VStack>
          );
        })}
      </HStack>
    </Box>
  );
};

export default BottomNav;
