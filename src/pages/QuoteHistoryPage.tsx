import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  Box,
  Button,
  Flex,
  Heading,
  HStack,
  Icon,
  IconButton,
  Input,
  InputGroup,
  InputLeftElement,
  Spinner,
  Table,
  Tbody,
  Td,
  Text,
  Th,
  Thead,
  Tr,
  useToast,
  AlertDialog,
  AlertDialogBody,
  AlertDialogContent,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogOverlay,
  useDisclosure,
} from '@chakra-ui/react';
import {
  FiChevronLeft,
  FiChevronRight,
  FiClock,
  FiSearch,
  FiTrash2,
  FiX,
} from 'react-icons/fi';
import { useHistory } from 'react-router-dom';
import { UserProfile } from '../components/UserProfile';
import { useAppStore } from '../store';
import {
  deleteQuoteHistory,
  getQuoteHistory,
  listQuoteHistory,
} from '../services/quoteHistoryService';
import type { ClientInfo } from '../types/client';
import type { Quote } from '../types/quote';
import type { QuoteHistoryListItem } from '../types/quoteHistory';
import { QUOTE_HISTORY_PAGE_SIZE } from '../types/quoteHistory';

function formatMoney(n: number): string {
  return `₹${Number(n || 0).toLocaleString('en-IN', {
    maximumFractionDigits: 0,
  })}`;
}

function formatDate(iso: string): string {
  try {
    return new Date(iso).toLocaleDateString('en-IN', {
      day: '2-digit',
      month: 'short',
      year: 'numeric',
    });
  } catch {
    return iso;
  }
}

/**
 * Lightweight quote history table only.
 * Does not load images / PDF / full preview chrome here.
 * Preview button → existing /preview (images load there).
 */
const QuoteHistoryPage: React.FC = () => {
  const routerHistory = useHistory();
  const toast = useToast();
  const setCurrentQuote = useAppStore((s) => s.setCurrentQuote);
  const setClientInfo = useAppStore((s) => s.setClientInfo);
  const { isOpen, onOpen, onClose } = useDisclosure();
  const cancelRef = useRef<HTMLButtonElement>(null);

  const [items, setItems] = useState<QuoteHistoryListItem[]>([]);
  const [page, setPage] = useState(1);
  const [totalPages, setTotalPages] = useState(1);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(true);
  const [openingId, setOpeningId] = useState<string | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [pendingDelete, setPendingDelete] = useState<QuoteHistoryListItem | null>(null);
  const [searchInput, setSearchInput] = useState('');
  const [activeQuery, setActiveQuery] = useState('');
  const [searching, setSearching] = useState(false);
  const loadSeqRef = useRef(0);
  const hasLoadedOnceRef = useRef(false);

  const load = useCallback(async (
    p: number,
    q: string,
    opts?: { silent?: boolean },
  ) => {
    const seq = ++loadSeqRef.current;
    const silent = !!opts?.silent && hasLoadedOnceRef.current;
    if (!silent) setLoading(true);
    else setSearching(true);

    const res = await listQuoteHistory(p, QUOTE_HISTORY_PAGE_SIZE, q);
    if (seq !== loadSeqRef.current) return; // stale response — ignore

    if (!silent) setLoading(false);
    else setSearching(false);

    if (!res) {
      toast({
        title: 'Could not load history',
        description: 'Check login / API, or create the quote_history table.',
        status: 'error',
        duration: 5000,
        isClosable: true,
      });
      setItems([]);
      return;
    }
    hasLoadedOnceRef.current = true;
    setItems(res.data || []);
    setPage(res.page || p);
    setTotalPages(res.totalPages || 1);
    setTotal(res.total || 0);
  }, [toast]);

  // Live search: each keystroke (debounced) filters the list
  useEffect(() => {
    const q = searchInput.trim();
    const handle = window.setTimeout(() => {
      setActiveQuery(q);
      void load(1, q, { silent: true });
    }, 250);
    return () => window.clearTimeout(handle);
  }, [searchInput, load]);

  const clearSearch = () => {
    setSearchInput('');
    // effect will load full list when input clears
  };

  const handlePreview = async (row: QuoteHistoryListItem) => {
    if (openingId) return;
    setOpeningId(row.id);
    try {
      const detail = await getQuoteHistory(row.id);
      if (!detail?.quoteData?.quote) {
        toast({
          title: 'Quote not found',
          status: 'error',
          duration: 3500,
          isClosable: true,
        });
        return;
      }
      const quote = detail.quoteData.quote as Quote;
      setCurrentQuote(quote);
      const client = detail.quoteData.client as ClientInfo | null | undefined;
      if (client && typeof client === 'object') {
        setClientInfo({
          name: client.name || '',
          company: client.company || '',
          address: client.address || '',
          gst: client.gst || '',
          phone: client.phone || '',
          email: client.email || '',
        });
      }
      // Navigate immediately — Preview page loads images progressively on its own.
      routerHistory.push('/preview');
    } finally {
      setOpeningId(null);
    }
  };

  const askDelete = (row: QuoteHistoryListItem) => {
    setPendingDelete(row);
    onOpen();
  };

  const confirmDelete = async () => {
    if (!pendingDelete) return;
    const id = pendingDelete.id;
    const wasLastOnPage = items.length <= 1 && page > 1;
    setDeletingId(id);

    // Optimistic UI — list stays snappy
    setItems((prev) => prev.filter((r) => r.id !== id));
    setTotal((t) => Math.max(0, t - 1));
    onClose();
    setPendingDelete(null);

    const ok = await deleteQuoteHistory(id);
    setDeletingId(null);
    if (!ok) {
      toast({
        title: 'Delete failed',
        status: 'error',
        duration: 3500,
        isClosable: true,
      });
      void load(page, activeQuery, { silent: true });
      return;
    }
    if (wasLastOnPage) {
      void load(page - 1, activeQuery, { silent: true });
    }
  };

  return (
    <Box minH="100vh" bg="#F8FAFC" pb={{ base: '80px', md: 8 }}>
      <Box
        bg="white"
        px={4}
        py={3}
        position="fixed"
        top={0}
        left={0}
        right={0}
        zIndex={1001}
        borderBottom="1px solid"
        borderColor="gray.100"
      >
        <Flex justify="space-between" align="center" maxW="960px" mx="auto">
          <HStack spacing={2}>
            <Box bg="brand.500" color="white" px={2} py={1} borderRadius="6px">
              <Icon as={FiClock} boxSize={4} />
            </Box>
            <Heading size="md" color="brand.500" fontWeight="800">
              Quote History
            </Heading>
          </HStack>
          <UserProfile />
        </Flex>
      </Box>

      <Box maxW="960px" mx="auto" px={{ base: 2, md: 4 }} pt="72px">
        <Flex
          direction={{ base: 'column', sm: 'row' }}
          align={{ base: 'stretch', sm: 'center' }}
          justify="space-between"
          gap={3}
          mb={3}
          px={1}
        >
          <Text fontSize="sm" color="gray.600">
            {total > 0
              ? `${total} quote${total === 1 ? '' : 's'}${activeQuery ? ` for “${activeQuery}”` : ''} · ${QUOTE_HISTORY_PAGE_SIZE}/page`
              : activeQuery
                ? `No quotes match “${activeQuery}”.`
                : 'Quotes save here after PDF download (data only).'}
          </Text>
          <HStack spacing={2} w={{ base: '100%', sm: 'auto' }} maxW={{ sm: '360px' }} flexShrink={0}>
            <InputGroup flex="1" h="40px">
              <InputLeftElement
                pointerEvents="none"
                h="40px"
                w="40px"
                display="flex"
                alignItems="center"
                justifyContent="center"
              >
                {searching ? (
                  <Spinner size="xs" color="brand.500" />
                ) : (
                  <Icon as={FiSearch} color="gray.400" boxSize={4} />
                )}
              </InputLeftElement>
              <Input
                placeholder="Type quote # or client…"
                value={searchInput}
                onChange={(e) => setSearchInput(e.target.value)}
                bg="white"
                borderRadius="8px"
                h="40px"
                pl="40px"
                fontSize="sm"
                autoComplete="off"
              />
            </InputGroup>
            {(searchInput || activeQuery) ? (
              <IconButton
                aria-label="Clear search"
                icon={<Icon as={FiX} />}
                size="sm"
                variant="ghost"
                h="40px"
                minW="40px"
                onClick={clearSearch}
                isDisabled={loading}
              />
            ) : null}
          </HStack>
        </Flex>

        {loading ? (
          <Flex justify="center" py={16}>
            <Spinner color="brand.500" size="lg" />
          </Flex>
        ) : items.length === 0 ? (
          <Box
            bg="white"
            borderRadius="10px"
            border="1px solid"
            borderColor="gray.100"
            p={8}
            textAlign="center"
          >
            <Text color="gray.600">
              {activeQuery ? 'No matching quotes.' : 'No quote history yet.'}
            </Text>
            {activeQuery ? (
              <Button mt={4} size="sm" variant="outline" onClick={clearSearch}>
                Clear search
              </Button>
            ) : (
              <Button mt={4} colorScheme="brand" size="sm" onClick={() => routerHistory.push('/')}>
                Go to Chat
              </Button>
            )}
          </Box>
        ) : (
          <Box
            bg="white"
            borderRadius="10px"
            border="1px solid"
            borderColor="gray.100"
            overflowX="auto"
          >
            <Table size="sm" variant="simple">
              <Thead bg="gray.50">
                <Tr>
                  <Th whiteSpace="nowrap">Quote #</Th>
                  <Th>Client</Th>
                  <Th isNumeric whiteSpace="nowrap">
                    Total
                  </Th>
                  <Th whiteSpace="nowrap">Date</Th>
                  <Th textAlign="right" whiteSpace="nowrap">
                    Action
                  </Th>
                </Tr>
              </Thead>
              <Tbody>
                {items.map((row) => (
                  <Tr key={row.id} _hover={{ bg: 'gray.50' }}>
                    <Td fontWeight="700" whiteSpace="nowrap" color="gray.800">
                      {row.quoteNumber}
                    </Td>
                    <Td maxW={{ base: '120px', md: '220px' }}>
                      <Text noOfLines={1} fontSize="sm">
                        {row.clientName || '—'}
                        {row.clientCompany ? ` · ${row.clientCompany}` : ''}
                      </Text>
                    </Td>
                    <Td isNumeric fontWeight="600" color="brand.600" whiteSpace="nowrap">
                      {formatMoney(row.total)}
                    </Td>
                    <Td whiteSpace="nowrap" fontSize="sm" color="gray.600">
                      {formatDate(row.createdAt)}
                    </Td>
                    <Td>
                      <HStack spacing={1} justify="flex-end">
                        <Button
                          size="xs"
                          colorScheme="brand"
                          variant="solid"
                          isLoading={openingId === row.id}
                          isDisabled={!!openingId && openingId !== row.id}
                          onClick={() => void handlePreview(row)}
                        >
                          Preview
                        </Button>
                        <IconButton
                          aria-label="Delete quote"
                          icon={<Icon as={FiTrash2} />}
                          size="xs"
                          variant="ghost"
                          colorScheme="red"
                          isDisabled={deletingId === row.id || !!openingId}
                          onClick={() => askDelete(row)}
                        />
                      </HStack>
                    </Td>
                  </Tr>
                ))}
              </Tbody>
            </Table>
          </Box>
        )}

        {totalPages > 1 && (
          <HStack justify="center" mt={5} spacing={3}>
            <IconButton
              aria-label="Previous page"
              icon={<FiChevronLeft />}
              size="sm"
              isDisabled={page <= 1 || loading}
              onClick={() => void load(page - 1, activeQuery)}
            />
            <Text fontSize="sm" fontWeight="600" color="gray.700">
              {page} / {totalPages}
            </Text>
            <IconButton
              aria-label="Next page"
              icon={<FiChevronRight />}
              size="sm"
              isDisabled={page >= totalPages || loading}
              onClick={() => void load(page + 1, activeQuery)}
            />
          </HStack>
        )}
      </Box>

      <AlertDialog isOpen={isOpen} leastDestructiveRef={cancelRef} onClose={onClose}>
        <AlertDialogOverlay>
          <AlertDialogContent mx={4}>
            <AlertDialogHeader fontSize="lg" fontWeight="700">
              Delete quote?
            </AlertDialogHeader>
            <AlertDialogBody>
              {pendingDelete
                ? `Remove ${pendingDelete.quoteNumber} from history?`
                : 'Remove this quote from history?'}
            </AlertDialogBody>
            <AlertDialogFooter>
              <Button ref={cancelRef} onClick={onClose} variant="ghost" size="sm">
                Cancel
              </Button>
              <Button
                colorScheme="red"
                ml={3}
                size="sm"
                onClick={() => void confirmDelete()}
                isLoading={!!deletingId}
              >
                Delete
              </Button>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialogOverlay>
      </AlertDialog>
    </Box>
  );
};

export default QuoteHistoryPage;
